import copy
import uuid
from datetime import date
from decimal import Decimal

from django.test import TestCase
from apps.core.models import Farm
from apps.livestock.models import Animal, AnimalAgreement, AgreementWithdrawal, AnimalSale, Paddock, PaddockMovement, PasturePayment
from apps.livestock.pasture import withdrawal_rent_statement, payment_cycle_start
from apps.production.models import Weighing
from apps.production.linked_weights import reconcile_weights
from .serializers import AnimalAgreementSerializer
from . import tests_sales, tests_pasture_payments


class AgreementWithdrawalTests(TestCase):
    setUp = tests_sales.SaleApiTests.setUp
    login = tests_sales.SaleApiTests.login
    agreement = tests_sales.SaleApiTests.agreement
    expense = tests_sales.SaleApiTests.expense
    sale = tests_sales.SaleApiTests.sale
    attach = tests_sales.SaleApiTests.attach
    push = tests_sales.SaleApiTests.push
    payment = tests_pasture_payments.PasturePaymentTests.payment

    def withdrawal(self, agreement, animal=None, **changes):
        animal = animal or self.animal
        animal.refresh_from_db(); agreement.refresh_from_db()
        destination = Paddock.objects.get_or_create(farm=self.farm, name='Regreso')[0]
        data = {'id': str(uuid.uuid4()), 'agreement': str(agreement.id), 'animal': str(animal.id),
                'date': '2026-11-15', 'reason': 'Regreso a mi finca', 'destination': str(destination.id), 'notes': '',
                'animal_version': animal.updated_at.isoformat(), 'agreement_version': agreement.updated_at.isoformat(),
                'final_weight': None if agreement.kind == 'pasture' else '280.00',
                'price_per_kg': None if agreement.kind == 'pasture' else '100.00',
                'monthly_rate': '300.00' if agreement.kind == 'pasture' else None}
        data.update(changes)
        return data

    def rent_agreement(self, start='2026-10-10'):
        agreement = self.agreement(kind='pasture')
        agreement.start_date = date.fromisoformat(start); agreement.save()
        return agreement

    def test_return_keeps_membership_owner_weights_and_retries_without_repeating_movement(self):
        self.login('boss'); agreement = self.agreement()
        reconcile_weights(self.farm.id)
        initial = Weighing.objects.get(source_type='agreement_initial')
        data = self.withdrawal(agreement)
        for _ in range(2):
            response = self.push(agreement_withdrawals=[data])
            self.assertEqual(response.status_code, 200, response.content)
        self.assertEqual(AgreementWithdrawal.objects.count(), 1)
        self.assertEqual(PaddockMovement.objects.count(), 1)
        self.assertFalse(AnimalSale.objects.exists())
        self.animal.refresh_from_db(); agreement.refresh_from_db(); initial.refresh_from_db()
        self.assertEqual(self.animal.status, 'active')
        self.assertEqual(self.animal.owner_id, self.owner.id)
        self.assertEqual(str(self.animal.paddock_id), data['destination'])
        self.assertEqual(self.animal.paddock_since.isoformat(), data['date'])
        self.assertEqual(len(agreement.animals), 1)
        self.assertEqual(agreement.status, 'settled')
        self.assertFalse(initial.voided)
        self.assertEqual(Weighing.objects.get(source_type='agreement_final').weight_kg, Decimal('280'))
        self.assertEqual(agreement.settlement['owner_total'], '23000.00')
        record = AgreementWithdrawal.objects.get()
        original = copy.deepcopy(record.result)
        Animal.objects.filter(pk=self.animal.pk).update(paddock_since='2026-11-20')
        self.assertEqual(self.push(agreement_withdrawals=[data]).status_code, 200)
        self.animal.refresh_from_db(); self.assertEqual(self.animal.paddock_since.isoformat(), '2026-11-20')
        self.assertEqual(AgreementWithdrawal.objects.get().result, original)

    def test_paid_anniversary_month_is_deducted_before_final_five_days(self):
        self.login('boss'); agreement = self.rent_agreement()
        old = self.payment(agreement, period='2026-10-01', date='2026-11-10', price_per_animal='300')
        self.assertEqual(self.push(pasture_payments=[old]).status_code, 200)
        original = copy.deepcopy(PasturePayment.objects.get().animals)
        data = self.withdrawal(agreement)
        self.assertEqual(self.push(agreement_withdrawals=[data]).status_code, 200)
        record = AgreementWithdrawal.objects.get(); statement = withdrawal_rent_statement(record)
        self.assertEqual(statement['stay_days'], 36)
        self.assertEqual(statement['total'], '350.00')
        self.assertEqual(statement['paid'], '300.00')
        self.assertEqual(statement['balance'], '50.00')
        self.assertEqual(statement['cycles'][0]['start'], '2026-10-10')
        self.assertEqual(statement['cycles'][0]['end'], '2026-11-10')
        self.assertEqual(statement['cycles'][1]['days'], 5)
        self.assertEqual(PasturePayment.objects.get().animals, original)
        self.assertEqual(payment_cycle_start(PasturePayment.objects.get()).isoformat(), '2026-10-10')

    def test_unpaid_month_and_final_fraction_and_later_receipts_keep_history(self):
        self.login('boss'); agreement = self.rent_agreement()
        self.assertEqual(self.push(agreement_withdrawals=[self.withdrawal(agreement)]).status_code, 200)
        record = AgreementWithdrawal.objects.get(); snapshot = copy.deepcopy(record.result)
        self.assertEqual(withdrawal_rent_statement(record)['balance'], '350.00')
        first = self.payment(agreement, period='2026-10-01', cycle_start='2026-10-10', date='2026-11-15', price_per_animal='300')
        final = self.payment(agreement, period='2026-11-01', cycle_start='2026-11-10', date='2026-11-15', price_per_animal='300')
        for payment in [first, final, final]:
            response = self.push(pasture_payments=[payment]); self.assertEqual(response.status_code, 200, response.content)
        self.assertEqual(PasturePayment.objects.count(), 2)
        self.assertEqual(PasturePayment.objects.get(pk=final['id']).total, Decimal('50'))
        record.refresh_from_db(); agreement.refresh_from_db()
        self.assertEqual(record.result, snapshot)
        self.assertEqual(withdrawal_rent_statement(record)['balance'], '0.00')
        self.assertEqual(agreement.settlement['expenses'], '350.00')
        response = self.client.get('/api/sync/pull', {'farm': str(self.farm.id)})
        self.assertEqual(response.data['agreement_withdrawals'][0]['rent_statement']['paid'], '350.00')
        self.assertEqual(len(response.data['agreements'][0]['animals']), 1)
        too_late = self.payment(agreement, period='2026-12-01', cycle_start='2026-12-10', date='2026-12-01', price_per_animal='300')
        self.assertEqual(self.push(pasture_payments=[too_late]).status_code, 400)

    def test_new_monthly_payment_requires_anniversary_and_completion(self):
        self.login('boss'); agreement = self.rent_agreement()
        payment = self.payment(agreement, period='2026-10-01', cycle_start='2026-10-10', date='2026-11-09')
        self.assertEqual(self.push(pasture_payments=[payment]).status_code, 400)
        payment['date'] = '2026-11-10'
        self.assertEqual(self.push(pasture_payments=[{**payment, 'cycle_start': '2026-10-01'}]).status_code, 400)
        self.assertEqual(self.push(pasture_payments=[payment]).status_code, 200)

    def test_month_end_anchor_and_exact_month_have_no_extra_day(self):
        self.login('boss'); agreement = self.rent_agreement('2026-01-31')
        data = self.withdrawal(agreement, date='2026-03-03')
        self.assertEqual(self.push(agreement_withdrawals=[data]).status_code, 200)
        statement = withdrawal_rent_statement(AgreementWithdrawal.objects.get())
        self.assertEqual(statement['cycles'][0]['end'], '2026-02-28')
        self.assertEqual(statement['cycles'][1]['days'], 3)
        self.assertEqual(statement['total'], '330.00')

    def test_exact_anniversary_and_overpayment_are_visible_without_fake_refunds(self):
        self.login('boss'); agreement = self.rent_agreement()
        payment = self.payment(agreement, period='2026-10-01', date='2026-11-10', price_per_animal='350')
        self.assertEqual(self.push(pasture_payments=[payment]).status_code, 200)
        self.assertEqual(self.push(agreement_withdrawals=[self.withdrawal(agreement, date='2026-11-10')]).status_code, 200)
        statement = withdrawal_rent_statement(AgreementWithdrawal.objects.get())
        self.assertEqual(len(statement['cycles']), 1)
        self.assertEqual(statement['balance'], '0.00')
        self.assertEqual(statement['total'], '350.00')

    def test_partial_withdrawal_and_sale_split_common_cents_once_then_close(self):
        self.login('boss'); other = Animal.objects.create(farm=self.farm, tag='SECOND', sex='M', category='calf')
        agreement = self.agreement([self.animal, other], expenses=[self.expense('1000.01')])
        data = self.withdrawal(agreement)
        self.assertEqual(self.push(agreement_withdrawals=[data]).status_code, 200)
        agreement.refresh_from_db(); self.assertEqual(agreement.status, 'active')
        record = AgreementWithdrawal.objects.get()
        self.assertEqual(record.result['settlement']['expenses'], '500.01')
        self.assertEqual(self.push(sales=[self.attach(self.sale(other, date='2026-11-16'), agreement)]).status_code, 200)
        agreement.refresh_from_db(); self.assertEqual(agreement.status, 'settled')
        self.assertEqual(agreement.settlement['expenses'], '1000.01')
        self.assertEqual(agreement.settlement['sale_value'], '56000.00')
        self.assertEqual(agreement.end_date.isoformat(), '2026-11-16')

    def test_returned_animal_can_enter_new_agreement_and_is_not_sold_under_old_terms(self):
        self.login('boss'); other = Animal.objects.create(farm=self.farm, tag='STAYS', sex='M', category='calf')
        agreement = self.agreement([self.animal, other])
        self.assertEqual(self.push(agreement_withdrawals=[self.withdrawal(agreement)]).status_code, 200)
        new = dict(AnimalAgreementSerializer(agreement).data)
        new.update(id=str(uuid.uuid4()), start_date='2026-11-16', animals=[new['animals'][0]])
        new.pop('withdrawals', None); new.pop('updated_at', None)
        response = self.push(agreements=[new]); self.assertEqual(response.status_code, 200, response.content)
        new_agreement = AnimalAgreement.objects.get(pk=new['id'])
        self.assertEqual(self.push(sales=[self.attach(self.sale(date='2026-11-17'), new_agreement)]).status_code, 200)
        self.assertEqual(AnimalSale.objects.get().lines[0]['agreement'], new['id'])

    def test_stale_duplicate_foreign_destination_and_loss_requirements_leave_no_effects(self):
        self.login('boss'); agreement = self.agreement()
        data = self.withdrawal(agreement)
        alien = Farm.objects.create(name='Private'); foreign = Paddock.objects.create(farm=alien, name='Private')
        for patch in [{'destination': str(foreign.id)}, {'date':'2026-08-01'}, {'date':'2099-01-01'}, {'animal_version':'2020-01-01T00:00:00Z'}, {'reason':''}, {'final_weight':None}, {'final_weight':'1', 'accept_loss':False}]:
            response = self.push(agreement_withdrawals=[{**data, **patch}])
            self.assertEqual(response.status_code, 400, response.content)
            self.assertFalse(AgreementWithdrawal.objects.exists())
            self.assertFalse(PaddockMovement.objects.exists())
        loss = {**data, 'final_weight':'1', 'accept_loss':True}
        self.assertEqual(self.push(agreement_withdrawals=[loss]).status_code, 200)
        self.assertEqual(self.push(agreement_withdrawals=[{**loss, 'notes':'rewrite'}]).status_code, 400)
        self.assertEqual(self.push(agreement_withdrawals=[self.withdrawal(agreement)]).status_code, 400)

    def test_batch_rollback_and_admin_only_receipts(self):
        self.login('boss'); agreement = self.agreement(); data = self.withdrawal(agreement)
        response = self.push(agreement_withdrawals=[data, {**data, 'id':str(uuid.uuid4())}])
        self.assertEqual(response.status_code, 400)
        self.assertFalse(AgreementWithdrawal.objects.exists()); self.assertFalse(PaddockMovement.objects.exists())
        self.assertEqual(self.push(agreement_withdrawals=[data]).status_code, 200)
        self.login()
        self.assertEqual(self.push(agreement_withdrawals=[data]).status_code, 400)
        pulled = self.client.get('/api/sync/pull', {'farm':str(self.farm.id)}).data
        self.assertEqual(pulled['agreement_withdrawals'], [])
        self.assertEqual(self.client.get('/api/sales/receipt', {'farm':str(self.farm.id), 'collection':'agreement_withdrawals', 'id':data['id']}).status_code, 403)

    def test_paid_membership_cannot_be_deleted_to_erase_history(self):
        self.login('boss'); other = Animal.objects.create(farm=self.farm, tag='KEEP', sex='M', category='calf')
        agreement = self.agreement([self.animal, other], kind='pasture')
        self.assertEqual(self.push(pasture_payments=[self.payment(agreement)]).status_code, 200)
        data = dict(AnimalAgreementSerializer(agreement).data); data['animals'] = data['animals'][1:]
        self.assertEqual(self.push(agreements=[data]).status_code, 400)
        data=dict(AnimalAgreementSerializer(agreement).data);data['start_date']='2026-09-10'
        self.assertEqual(self.push(agreements=[data]).status_code,400)
        agreement.refresh_from_db(); self.assertEqual(len(agreement.animals), 2)

    def test_two_offline_returns_in_one_batch_keep_original_common_cost_allocation(self):
        self.login('boss'); other=Animal.objects.create(farm=self.farm,tag='RETURN-SECOND',sex='M',category='calf')
        agreement=self.agreement([self.animal,other],expenses=[self.expense('1000.01')])
        first=self.withdrawal(agreement);second=self.withdrawal(agreement,other)
        response=self.push(agreement_withdrawals=[first,second])
        self.assertEqual(response.status_code,200,response.content)
        self.assertEqual(AgreementWithdrawal.objects.count(),2)
        self.assertEqual(PaddockMovement.objects.count(),2)
        agreement.refresh_from_db()
        self.assertEqual(agreement.status,'settled')
        self.assertEqual(agreement.settlement['expenses'],'1000.01')

    def test_release_marker_is_public_but_contains_no_farm_data(self):
        response=self.client.get('/api/release')
        self.assertEqual(response.status_code,200)
        self.assertEqual(response.data,{'release':'agreement-withdrawals-v2'})

    def batch(self, agreement, animals):
        batch_id=str(uuid.uuid4())
        return [{**self.withdrawal(agreement,animal), 'batch_id':batch_id,'batch_size':len(animals)} for animal in animals]

    def test_batch_of_twenty_five_returns_one_movement_and_retries_as_one_confirmation(self):
        self.login('boss')
        animals=[self.animal]+[Animal.objects.create(farm=self.farm,tag=f'BATCH-{i}',sex='M',category='calf') for i in range(24)]
        agreement=self.agreement(animals)
        rows=self.batch(agreement,animals)
        for _ in range(2):
            response=self.push(agreement_withdrawals=rows)
            self.assertEqual(response.status_code,200,response.content)
        self.assertEqual(AgreementWithdrawal.objects.count(),25)
        self.assertEqual(PaddockMovement.objects.count(),1)
        self.assertEqual(len(PaddockMovement.objects.get().animals),25)
        self.assertEqual(Animal.objects.filter(paddock_id=rows[0]['destination']).count(),25)
        receipt=self.client.get('/api/sales/receipt',{'farm':str(self.farm.id),'collection':'agreement_withdrawals','batch_id':rows[0]['batch_id']})
        self.assertEqual(receipt.status_code,200)
        self.assertEqual(len(receipt.data['records']),25)
        self.assertEqual({r['batch_size'] for r in receipt.data['records']},{25})

    def test_invalid_animal_rolls_back_entire_selected_list_and_location(self):
        self.login('boss');other=Animal.objects.create(farm=self.farm,tag='INVALID-BATCH',sex='M',category='calf')
        agreement=self.agreement([self.animal,other]);rows=self.batch(agreement,[self.animal,other])
        rows[1]['final_weight']=None
        response=self.push(agreement_withdrawals=rows)
        self.assertEqual(response.status_code,400)
        self.assertFalse(AgreementWithdrawal.objects.exists());self.assertFalse(PaddockMovement.objects.exists())
        self.animal.refresh_from_db();self.assertIsNone(self.animal.paddock_id)
        agreement.refresh_from_db();self.assertEqual(agreement.status,'active');self.assertIsNone(agreement.animals[0]['final_weight'])

    def test_incomplete_or_rewritten_confirmed_lists_are_rejected(self):
        self.login('boss');other=Animal.objects.create(farm=self.farm,tag='COMPLETE',sex='M',category='calf')
        agreement=self.agreement([self.animal,other]);rows=self.batch(agreement,[self.animal,other])
        self.assertEqual(self.push(agreement_withdrawals=rows[:1]).status_code,400)
        self.assertFalse(AgreementWithdrawal.objects.exists())
        mixed=copy.deepcopy(rows);mixed[1]['date']='2026-11-16'
        self.assertEqual(self.push(agreement_withdrawals=mixed).status_code,400)
        self.assertEqual(self.push(agreement_withdrawals=rows).status_code,200)
        self.assertEqual(self.push(agreement_withdrawals=[{**rows[0],'batch_size':1}]).status_code,400)
        self.login()
        self.assertEqual(self.client.get('/api/sales/receipt',{'farm':str(self.farm.id),'collection':'agreement_withdrawals','batch_id':rows[0]['batch_id']}).status_code,403)
