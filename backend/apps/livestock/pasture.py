"""Append-only records of rent already paid, never bank transfers."""
from calendar import monthrange
from datetime import date
from decimal import Decimal
from uuid import UUID, uuid5, NAMESPACE_URL
from django.utils import timezone
from .models import Animal, AnimalSale, SaleExpense, PasturePayment, AgreementWithdrawal
from .agreements import amount, money, calculate_settlement


def cycle_date(entry, year, month):
    return date(year, month, min(entry.day, monthrange(year, month)[1]))


def next_cycle(entry, start):
    month = start.month % 12 + 1
    year = start.year + (start.month == 12)
    return cycle_date(entry, year, month)


def payment_cycle_start(payment):
    return payment.cycle_start or cycle_date(payment.agreement.start_date, payment.period.year, payment.period.month)


def cycle_charge(entry, start, exit_date, monthly_rate):
    end = next_cycle(entry, start)
    stop = min(end, exit_date) if exit_date else end
    days = max(0, (stop - start).days)
    partial = stop < end
    value = monthly_rate * Decimal(days) / 30 if partial else monthly_rate
    return {'start': start.isoformat(), 'end': stop.isoformat(), 'days': days,
            'partial': partial, 'amount': money(value)}


def withdrawal_rent_statement(record):
    entry = record.agreement.start_date
    paid_by_cycle = {}
    rates = {}
    for payment in record.agreement.pasture_payments.all():
        row = next((r for r in payment.animals if r['animal'] == str(record.animal_id)), None)
        if row:
            key = payment_cycle_start(payment).isoformat()
            paid_by_cycle[key] = paid_by_cycle.get(key, Decimal(0)) + Decimal(row.get('amount', str(payment.price_per_animal)))
            rates[key] = payment.price_per_animal
    cycles, current = [], entry
    while current < record.date:
        if len(cycles) >= 1200:
            raise ValueError('La estadía supera el máximo de 100 años. Revisá la fecha de entrega.')
        full = next_cycle(entry, current) <= record.date
        rate = rates.get(current.isoformat(), record.monthly_rate) if full else record.monthly_rate
        row = cycle_charge(entry, current, record.date, rate)
        paid = paid_by_cycle.get(current.isoformat(), Decimal(0))
        row.update(paid=money(paid), balance=money(Decimal(row['amount']) - paid))
        cycles.append(row)
        current = next_cycle(entry, current)
    total = sum((Decimal(r['amount']) for r in cycles), Decimal(0))
    paid = sum(paid_by_cycle.values(), Decimal(0))
    return {'entry_date': entry.isoformat(), 'exit_date': record.date.isoformat(),
            'stay_days': (record.date-entry).days, 'monthly_rate': money(record.monthly_rate),
            'total': money(total), 'paid': money(paid), 'balance': money(total-paid), 'cycles': cycles}


def pasture_expenses(agreement):
    if agreement.kind != 'pasture':
        return []
    return [{'id':str(uuid5(NAMESPACE_URL,f'bovinonic:rent:{p.id}:{row["animal"]}')),
             'date':p.date.isoformat(),'concept':f'Alquiler {p.period:%Y-%m}',
             'amount':row.get('amount',money(p.price_per_animal)),'paid_by':'owner','animal':row['animal']}
            for p in sorted(agreement.pasture_payments.all(), key=lambda p: (p.period, str(p.id))) for row in p.animals]


def normalize_pasture_payment(attrs, farm_id, existing=None):
    attrs.setdefault('cycle_start', None)
    ids = [str(i) for i in attrs.pop('animal_ids')]
    if not ids or len(ids) > 500 or len(set(ids)) != len(ids):
        raise ValueError('Seleccioná entre 1 y 500 animales distintos.')
    if existing:
        if existing.farm_id != farm_id or set(ids) != {r['animal'] for r in existing.animals} or any(getattr(existing,k) != v for k,v in attrs.items()):
            raise ValueError('Un pago confirmado no se puede modificar. Su comprobante se conserva como historial.')
        return {**attrs, 'animals':existing.animals,'total':existing.total,'currency':existing.currency,'recipient':existing.recipient}
    agreement = attrs['agreement']
    if agreement.kind != 'pasture':
        raise ValueError('Las mensualidades corresponden únicamente a acuerdos de pasto alquilado.')
    period, paid = attrs['period'], attrs['date']
    end_month = date(period.year,period.month,monthrange(period.year,period.month)[1])
    if period.day != 1 or period > timezone.localdate().replace(day=1) or end_month < agreement.start_date or (agreement.end_date and period > agreement.end_date):
        raise ValueError('Elegí un mes transcurrido o actual que corresponda al período del acuerdo.')
    if paid > timezone.localdate() or paid < agreement.start_date or paid < period:
        raise ValueError('La fecha de pago debe estar entre el inicio del mes/acuerdo y hoy.')
    cycle_start = attrs['cycle_start']
    if cycle_start:
        expected = cycle_date(agreement.start_date, period.year, period.month)
        if cycle_start != expected or cycle_start < agreement.start_date or cycle_start > timezone.localdate():
            raise ValueError('El ciclo debe comenzar en el aniversario de la entrega, no ser anterior a ella ni futuro.')
    members = {r['animal']:r for r in agreement.animals}
    animals = {str(a.id):a for a in Animal.objects.filter(farm_id=farm_id,pk__in=ids)}
    sales = {r['animal']:s.date for s in AnimalSale.objects.filter(farm_id=farm_id) for r in s.lines if r.get('agreement') == str(agreement.id)}
    already = {r['animal'] for p in PasturePayment.objects.filter(agreement=agreement,period=period) for r in p.animals}
    withdrawals = {str(r.animal_id): r.date for r in agreement.withdrawals.all()}
    withdrawal_rates = {str(r.animal_id): r.monthly_rate for r in agreement.withdrawals.all()}
    rows = []
    for animal_id in ids:
        animal = animals.get(animal_id)
        if animal_id not in members or not animal:
            raise ValueError('Todos los animales deben pertenecer a este acuerdo y finca.')
        if animal_id in already:
            raise ValueError(f'{animal.tag}: la mensualidad de ese mes ya está registrada.')
        exit_date = withdrawals.get(animal_id) or sales.get(animal_id) or (animal.status_changed_at if animal.status != 'active' else None)
        if (exit_date and (exit_date <= cycle_start if cycle_start else exit_date < period)) or (animal.birth_date and animal.birth_date > end_month):
            raise ValueError(f'{animal.tag}: no corresponde incluirlo en ese mes.')
        row = {'animal':animal_id,'tag':members[animal_id]['tag'],'name':members[animal_id].get('name','')}
        if cycle_start:
            charge = cycle_charge(agreement.start_date, cycle_start, exit_date, attrs['price_per_animal'])
            if charge['partial'] and animal_id in withdrawal_rates and attrs['price_per_animal'] != withdrawal_rates[animal_id]:
                raise ValueError(f'{animal.tag}: usá la mensualidad confirmada en su retiro para pagar la fracción final.')
            if paid < date.fromisoformat(charge['end']):
                raise ValueError(f'{animal.tag}: esta mensualidad se paga al cumplir el ciclo o al retirarlo.')
            row.update(amount=charge['amount'], billing=charge)
        elif animal_id in withdrawals:
            raise ValueError('Actualizá la aplicación para pagar por ciclos la estadía de un animal retirado.')
        rows.append(row)
    total = sum((Decimal(row.get('amount', str(attrs['price_per_animal']))) for row in rows), Decimal(0))
    attrs.update(animals=rows,total=amount(total,minimum=Decimal('.01')),currency=agreement.currency,recipient=agreement.partner_name)
    return attrs


def pasture_settlement(agreement):
    extra = []
    for sale in AnimalSale.objects.filter(farm_id=agreement.farm_id):
        ids = {r['animal'] for r in sale.lines if r.get('agreement') == str(agreement.id)}
        extra.extend(e for r in sale.lines if r['animal'] in ids for e in r['expenses'])
        extra.extend({'amount':money(e.amount),'paid_by':e.paid_by} for e in SaleExpense.objects.filter(sale=sale,animal_id__in=ids))
    return calculate_settlement('pasture',agreement.animals,agreement.expenses+pasture_expenses(agreement)+extra,agreement.owner_share)


def refresh_pasture_payment(payment):
    agreement = payment.agreement
    AgreementWithdrawal.objects.filter(agreement=agreement).update(updated_at=timezone.now())
    related = [s for s in AnimalSale.objects.filter(farm_id=payment.farm_id) if any(r.get('agreement') == str(agreement.id) for r in s.lines)]
    for sale in related:
        AnimalSale.objects.filter(pk=sale.pk).update(updated_at=timezone.now())
    if agreement.status == 'settled':
        agreement.settlement = pasture_settlement(agreement)
        agreement.save()
    else:
        type(agreement).objects.filter(pk=agreement.pk).update(updated_at=timezone.now())
