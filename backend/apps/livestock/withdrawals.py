"""Individual returns and settlements; caller holds the farm sync transaction lock."""
from datetime import date
from decimal import Decimal
from uuid import UUID, uuid5, NAMESPACE_URL

from django.utils import timezone
from django.utils.dateparse import parse_datetime

from .agreements import calculate_settlement
from .models import Animal, AnimalSale, AgreementWithdrawal, PaddockMovement


def normalize_withdrawal(attrs, farm_id, record_id, agreement_versions=None):
    record_id = UUID(str(record_id))
    accept_loss = attrs.pop('accept_loss', False)
    attrs.setdefault('notes', '')
    for key in ('final_weight', 'price_per_kg', 'monthly_rate'):
        attrs.setdefault(key, None)
    attrs['reason'] = attrs['reason'].strip()
    attrs['notes'] = attrs['notes'].strip()
    existing = AgreementWithdrawal.objects.filter(pk=record_id).first()
    if existing:
        if existing.farm_id != farm_id or any(getattr(existing, key) != value for key, value in attrs.items()):
            raise ValueError('Este retiro ya está confirmado. Su historial y liquidación están protegidos.')
        return attrs
    agreement, animal, day = attrs['agreement'], attrs['animal'], attrs['date']
    row = next((r for r in agreement.animals if r['animal'] == str(animal.id)), None)
    if agreement.status != 'active' or not row or animal.status != 'active':
        raise ValueError('Elegí un animal activo que permanezca en este acuerdo en curso.')
    if AgreementWithdrawal.objects.filter(agreement=agreement, animal=animal).exists():
        raise ValueError('El animal ya tiene un retiro confirmado de este acuerdo.')
    if any(r['animal'] == str(animal.id) for sale in AnimalSale.objects.filter(farm_id=farm_id) for r in sale.lines):
        raise ValueError('El animal tiene una venta confirmada; revisá su historial.')
    if not attrs['reason'] or day < agreement.start_date or day > timezone.localdate():
        raise ValueError('Indicá el motivo y una fecha entre la entrega y hoy.')
    if (animal.birth_date and day < animal.birth_date) or (animal.paddock_since and day < animal.paddock_since):
        raise ValueError('El regreso no puede ser anterior al nacimiento ni al último traslado del animal.')
    expected_version = agreement.updated_at if agreement_versions is None else agreement_versions.setdefault(agreement.pk, agreement.updated_at)
    if parse_datetime(attrs['animal_version']) != animal.updated_at or parse_datetime(attrs['agreement_version']) != expected_version:
        raise ValueError('El animal o el acuerdo cambiaron. Sincronizá y revisá el retiro pendiente.')
    if row.get('final_date') and date.fromisoformat(row['final_date']) > day:
        raise ValueError('Hay un pesaje final posterior al retiro. Revisá las fechas del acuerdo.')
    if agreement.kind == 'pasture':
        if attrs['monthly_rate'] is None:
            raise ValueError('Indicá la mensualidad por animal para calcular el alquiler hasta la salida.')
        if attrs['price_per_kg'] is not None:
            raise ValueError('El retiro del alquiler no lleva precio de venta por kg.')
        from .pasture import payment_cycle_start
        if any(payment_cycle_start(payment) > day for payment in agreement.pasture_payments.all()
               if any(r['animal'] == str(animal.id) for r in payment.animals)):
            raise ValueError('Hay pagos de ciclos posteriores a esta salida. Revisá las fechas antes de retirar.')
    else:
        if attrs['monthly_rate'] is not None or attrs['final_weight'] is None or attrs['price_per_kg'] is None:
            raise ValueError('Para liquidar a medias, indicá peso final y precio por kg.')
        settlement = withdrawal_settlement(agreement, animal, attrs['final_weight'], attrs['price_per_kg'])
        if Decimal(settlement.get('net_gain', '0')) < 0 and accept_loss is not True:
            raise ValueError('La liquidación tiene pérdida. Confirmá expresamente su reparto.')
    return attrs


def withdrawal_settlement(agreement, animal, weight, price):
    from .sales import allocated_expenses
    row = next(r for r in agreement.animals if r['animal'] == str(animal.id))
    return calculate_settlement(agreement.kind,
        [{**row, 'final_weight': str(weight), 'price_per_kg': str(price)}],
        allocated_expenses(agreement, str(animal.id)), agreement.owner_share)


def apply_withdrawal(record):
    from .sales import allocated_expenses, refresh_agreement
    from .pasture import withdrawal_rent_statement
    agreement, animal = record.agreement, record.animal
    record.result = {
        'entry_date': agreement.start_date.isoformat(), 'exit_date': record.date.isoformat(),
        'stay_days': (record.date - agreement.start_date).days,
        'external_farm': agreement.external_farm, 'partner_name': agreement.partner_name,
        'destination_farm': agreement.farm.name, 'destination_paddock': record.destination.name,
        'kind': agreement.kind, 'currency': agreement.currency,
        'owner_share': str(agreement.owner_share),
        'allocated_expenses': allocated_expenses(agreement, str(animal.id)),
    }
    if agreement.kind == 'pasture':
        record.result['rent_at_withdrawal'] = withdrawal_rent_statement(record)
    else:
        record.result['settlement'] = withdrawal_settlement(agreement, animal, record.final_weight, record.price_per_kg)
    movement_id = uuid5(NAMESPACE_URL, f'bovinonic:withdrawal:{record.id}')
    PaddockMovement.objects.create(id=movement_id, farm=record.farm, date=record.date,
        destination=record.destination,
        animals=[{'animal': str(animal.id), 'from_paddock': None,
                  'previous_movement': str(animal.paddock_movement) if animal.paddock_movement else None}],
        notes=f'Regreso de {agreement.external_farm}: {record.reason}'[:500])
    record.result['movement'] = str(movement_id)
    record.save()
    Animal.objects.filter(pk=animal.pk).update(paddock=record.destination,
        paddock_since=record.date, paddock_movement=movement_id, updated_at=timezone.now())
    # Retain the original membership and its initial weight; attach the final reading.
    if record.final_weight is not None:
        agreement.animals = [{**row, 'final_weight': str(record.final_weight),
            'final_date': record.date.isoformat(),
            **({'price_per_kg': str(record.price_per_kg)} if record.price_per_kg is not None else {})}
            if row['animal'] == str(animal.id) else row for row in agreement.animals]
        agreement.save()
    refresh_agreement(agreement)
