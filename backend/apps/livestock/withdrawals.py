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
    attrs.setdefault('batch_id', None)
    attrs.setdefault('batch_size', 1)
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
    movement_key = f'bovinonic:withdrawal-batch:{record.batch_id}' if record.batch_id else f'bovinonic:withdrawal:{record.id}'
    movement_id = uuid5(NAMESPACE_URL, movement_key)
    row = {'animal': str(animal.id), 'from_paddock': None,
           'previous_movement': str(animal.paddock_movement) if animal.paddock_movement else None}
    movement = PaddockMovement.objects.filter(pk=movement_id).first()
    if movement:
        movement.animals.append(row)
        movement.save()
    else:
        PaddockMovement.objects.create(id=movement_id, farm=record.farm, date=record.date,
            destination=record.destination, animals=[row],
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


def validate_withdrawal_batches(records, farm_id):
    """A confirmation is submitted whole, including on retries."""
    if not isinstance(records, list) or any(not isinstance(row, dict) for row in records):
        raise ValueError('Revisá la lista de animales del retiro.')
    groups = {}
    for record in records:
        if record.get('batch_id'):
            key = str(UUID(str(record['batch_id'])))
            groups.setdefault(key, []).append(record)
        elif record.get('batch_size', 1) != 1:
            raise ValueError('La lista de retiros está incompleta. Revisala antes de confirmar.')
    for key, rows in groups.items():
        size = rows[0].get('batch_size')
        if type(size) is not int or not 1 <= size <= 500 or len(rows) != size or any(row.get('batch_size') != size for row in rows):
            raise ValueError('Enviá todos los animales de la lista en una sola confirmación.')
        ids = {str(UUID(str(row.get('id')))) for row in rows}
        animals = {str(UUID(str(row.get('animal')))) for row in rows}
        if len(ids) != size or len(animals) != size:
            raise ValueError('La lista contiene animales o retiros repetidos.')
        if any(any(row.get(field) != rows[0].get(field) for field in ('agreement', 'date', 'destination', 'reason', 'notes')) for row in rows):
            raise ValueError('Todos los animales de la lista deben compartir acuerdo, fecha, destino y motivo.')
        existing = list(AgreementWithdrawal.objects.filter(batch_id=key))
        if existing and (any(row.farm_id != farm_id for row in existing) or {str(row.id) for row in existing} != ids):
            raise ValueError('Esta confirmación ya está registrada y su lista está protegida.')
