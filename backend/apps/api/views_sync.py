from datetime import timedelta

from django.db import IntegrityError, transaction
from django.utils import timezone
from django.utils.dateparse import parse_datetime
from rest_framework import status
from rest_framework.response import Response
from rest_framework.views import APIView

from apps.core.models import Farm, FarmMembership
from apps.health.models import HealthEvent
from apps.livestock.models import Animal, AnimalLot, AnimalAgreement, AnimalSale, SalePayment, SaleExpense, Brand, Owner, Paddock, PaddockMovement, PasturePayment, AgreementWithdrawal
from apps.livestock.sales import apply_sale, refresh_sale_agreements
from apps.production.models import Milking, Weighing, DailyMilkProduction
from apps.reproduction.models import (
    DRYING_OFF_DAYS_BEFORE_CALVING,
    GESTATION_DAYS,
    ReproductiveEvent,
    CalvingRecord,
)

from .permissions import HasFarmMembership
from .serializers import (
    AnimalSerializer,
    AnimalLotSerializer,
    AnimalAgreementSerializer,
    AnimalSaleSerializer,
    SalePaymentSerializer,
    SaleExpenseSerializer,
    BrandSerializer,
    HealthEventSerializer,
    MilkingSerializer,
    DailyMilkProductionSerializer,
    OwnerSerializer,
    PaddockSerializer,
    PaddockMovementSerializer,
    PasturePaymentSerializer,
    ReproductiveEventSerializer,
    WeighingSerializer,
    CalvingRecordSerializer,
    AgreementWithdrawalSerializer,
)

PULL_COLLECTIONS = {
    'agreement_withdrawals': (AgreementWithdrawal, AgreementWithdrawalSerializer),
    'calvings': (CalvingRecord, CalvingRecordSerializer),
    'pasture_payments': (PasturePayment, PasturePaymentSerializer),
    'paddock_movements': (PaddockMovement, PaddockMovementSerializer),
    "owners": (Owner, OwnerSerializer),
    "brands": (Brand, BrandSerializer),
    "paddocks": (Paddock, PaddockSerializer),
    "lots": (AnimalLot, AnimalLotSerializer),
    "animals": (Animal, AnimalSerializer),
    "agreements": (AnimalAgreement, AnimalAgreementSerializer),
    "weighings": (Weighing, WeighingSerializer),
    "milkings": (Milking, MilkingSerializer),
    'daily_milk': (DailyMilkProduction, DailyMilkProductionSerializer),
    "reproductive_events": (ReproductiveEvent, ReproductiveEventSerializer),
    "health_events": (HealthEvent, HealthEventSerializer),
    'sales': (AnimalSale, AnimalSaleSerializer),
    'sale_payments': (SalePayment, SalePaymentSerializer),
    'sale_expenses': (SaleExpense, SaleExpenseSerializer),
}

WRITE_COLLECTIONS = {
    "owners": (Owner, OwnerSerializer, FarmMembership.Role.ADMIN),
    "brands": (Brand, BrandSerializer, FarmMembership.Role.ADMIN),
    "paddocks": (Paddock, PaddockSerializer, FarmMembership.Role.ADMIN),
    "lots": (AnimalLot, AnimalLotSerializer, FarmMembership.Role.TECHNICIAN),
    "animals": (Animal, AnimalSerializer, FarmMembership.Role.TECHNICIAN),
    "agreements": (AnimalAgreement, AnimalAgreementSerializer, FarmMembership.Role.ADMIN),
    "weighings": (Weighing, WeighingSerializer, FarmMembership.Role.OPERATOR),
    "milkings": (Milking, MilkingSerializer, FarmMembership.Role.OPERATOR),
    'daily_milk': (DailyMilkProduction, DailyMilkProductionSerializer, FarmMembership.Role.OPERATOR),
    "reproductive_events": (
        ReproductiveEvent,
        ReproductiveEventSerializer,
        FarmMembership.Role.TECHNICIAN,
    ),
    "health_events": (
        HealthEvent,
        HealthEventSerializer,
        FarmMembership.Role.TECHNICIAN,
    ),
    'sales': (AnimalSale, AnimalSaleSerializer, FarmMembership.Role.ADMIN),
    'sale_payments': (SalePayment, SalePaymentSerializer, FarmMembership.Role.ADMIN),
    'sale_expenses': (SaleExpense, SaleExpenseSerializer, FarmMembership.Role.ADMIN),
    'paddock_movements': (PaddockMovement, PaddockMovementSerializer, FarmMembership.Role.TECHNICIAN),
    'pasture_payments': (PasturePayment, PasturePaymentSerializer, FarmMembership.Role.ADMIN),
    'calvings': (CalvingRecord, CalvingRecordSerializer, FarmMembership.Role.TECHNICIAN),
    'agreement_withdrawals': (AgreementWithdrawal, AgreementWithdrawalSerializer, FarmMembership.Role.ADMIN),
}

EVENT_MODELS = (Weighing, Milking, ReproductiveEvent, HealthEvent)
CATALOG_MODELS = (Animal, AnimalLot, AnimalAgreement, Owner, Brand, Paddock)

ROLE_RANK = {
    FarmMembership.Role.OPERATOR: 1,
    FarmMembership.Role.TECHNICIAN: 2,
    FarmMembership.Role.ADMIN: 3,
}


class SyncStateView(APIView):
    permission_classes = [HasFarmMembership]

    def get(self, request):
        farm = request.farm_membership.farm
        return Response({'data_version': farm.data_version, 'farm_name': farm.name, 'features': ['agreement-withdrawals-v1', 'agreement-withdrawal-batches-v1']})


class SyncPullView(APIView):
    permission_classes = [HasFarmMembership]

    def get(self, request):
        sync_cursor = timezone.now().isoformat()
        farm_id = request.farm_membership.farm_id
        since_param = request.query_params.get("since")
        if since_param and " " in since_param:
            since_param = since_param.replace(" ", "+")
        try:
            since = parse_datetime(since_param) if since_param else None
        except ValueError:
            since = None
        if since_param and (since is None or timezone.is_naive(since)):
            return Response(
                {"detail": "El marcador de sincronización debe incluir fecha, hora y zona horaria."},
                status=status.HTTP_400_BAD_REQUEST,
            )

        payload = {}
        for name, (model, serializer_class) in PULL_COLLECTIONS.items():
            if name in ('agreements', 'sales', 'sale_payments', 'sale_expenses', 'pasture_payments', 'agreement_withdrawals') and request.farm_membership.role != FarmMembership.Role.ADMIN:
                payload[name] = []
                continue
            queryset = model.objects.filter(farm_id=farm_id)
            if model is AnimalAgreement:
                queryset = queryset.prefetch_related('withdrawals', 'pasture_payments')
            elif model is AgreementWithdrawal:
                queryset = queryset.select_related('agreement').prefetch_related('agreement__pasture_payments')
            if since:
                queryset = queryset.filter(updated_at__gt=since)
            payload[name] = serializer_class(queryset, many=True).data
        payload["sync_cursor"] = sync_cursor
        return Response(payload)


def _apply_computed_fields(model, validated):
    if model is ReproductiveEvent:
        validated['estimated_calving_date'] = None
        validated['suggested_drying_off_date'] = None
        if (
            validated.get("type") == ReproductiveEvent.Type.SERVICE
            and not validated.get("estimated_calving_date")
        ):
            validated["estimated_calving_date"] = validated["date"] + timedelta(
                days=GESTATION_DAYS
            )
        if validated.get("estimated_calving_date") and not validated.get(
            "suggested_drying_off_date"
        ):
            validated["suggested_drying_off_date"] = validated[
                "estimated_calving_date"
            ] - timedelta(days=DRYING_OFF_DAYS_BEFORE_CALVING)
    elif model is HealthEvent:
        validated['withdrawal_end_date'] = None
        if validated.get("withdrawal_days") and not validated.get(
            "withdrawal_end_date"
        ):
            validated["withdrawal_end_date"] = validated["date"] + timedelta(
                days=validated["withdrawal_days"]
            )


class SyncBatchView(APIView):
    permission_classes = [HasFarmMembership]

    def post(self, request):
        farm_id = request.farm_membership.farm_id
        membership = request.farm_membership
        results = {}
        errors = {}

        authorized = {}
        for name, (model, serializer_class, min_role) in WRITE_COLLECTIONS.items():
            records = request.data.get(name, [])
            if not records:
                continue
            if ROLE_RANK[membership.role] < ROLE_RANK[min_role]:
                errors[name] = "Tu rol no puede escribir esta colección."
                continue
            authorized[name] = (model, serializer_class, records)

        if errors:
            return Response(
                {"detail": "Colecciones sin permiso.", "errors": errors},
                status=status.HTTP_400_BAD_REQUEST,
            )

        try:
            with transaction.atomic():
                # Serialize reset and uploads so an old device cannot recreate test data.
                farm = Farm.objects.select_for_update().get(pk=farm_id)
                version = request.data.get('data_version', 0)
                if type(version) is not int or version != farm.data_version:
                    return Response(
                        {'detail': 'La finca fue reiniciada. Actualizá la aplicación y sincronizá antes de guardar.', 'code': 'farm_reset'},
                        status=status.HTTP_409_CONFLICT,
                    )
                for name, (model, serializer_class, records) in authorized.items():
                    if model is AgreementWithdrawal:
                        from apps.livestock.withdrawals import apply_withdrawal, validate_withdrawal_batches
                        validate_withdrawal_batches(records, farm_id)
                        entries = []
                        withdrawal_versions = {}
                        for record in records:
                            record_id = record.get('id')
                            data = {k: v for k, v in record.items() if k != 'id'}
                            data['farm'] = str(farm_id)
                            serializer = serializer_class(data=data, context={'farm_id': farm_id, 'record_id': record_id, 'withdrawal_versions': withdrawal_versions})
                            if not serializer.is_valid():
                                errors[name] = [{'id': record_id, 'error': serializer.errors}]
                                raise ValueError('Revisá el retiro y la liquidación del animal.')
                            existing = AgreementWithdrawal.objects.filter(pk=record_id).first()
                            if not existing:
                                obj = AgreementWithdrawal.objects.create(id=record_id, **serializer.validated_data)
                                apply_withdrawal(obj)
                            entries.append({'id': str(record_id), 'status': 'updated' if existing else 'created'})
                        results[name] = entries
                        continue
                    if model is CalvingRecord:
                        from apps.reproduction.calvings import apply_calving
                        entries=[]
                        for record in records:
                            record_id=record.get('id')
                            data={k:v for k,v in record.items() if k!='id'};data['farm']=str(farm_id)
                            serializer=serializer_class(data=data,context={'farm_id':farm_id,'record_id':record_id})
                            if not serializer.is_valid():
                                errors[name]=[{'id':record_id,'error':serializer.errors}]
                                raise ValueError('Revisá el parto y sus crías.')
                            existing=CalvingRecord.objects.filter(pk=record_id).first()
                            if not existing:
                                obj=CalvingRecord.objects.create(id=record_id,**serializer.validated_data)
                                apply_calving(obj)
                            entries.append({'id':str(record_id),'status':'updated' if existing else 'created'})
                        results[name]=entries
                        continue
                    if model is PaddockMovement:
                        entries = []
                        for record in records:
                            record_id = record.get('id')
                            data = {**record, 'farm': str(farm_id)}
                            serializer = serializer_class(data=data, context={'farm_id': farm_id, 'record_id': record_id})
                            if not serializer.is_valid():
                                errors[name] = [{'id': record_id, 'error': serializer.errors}]
                                raise ValueError('Revisá el traslado de potrero.')
                            existing = PaddockMovement.objects.filter(pk=record_id).first()
                            if not existing:
                                movement = PaddockMovement.objects.create(**serializer.validated_data)
                                Animal.objects.filter(farm_id=farm_id, pk__in=[r['animal'] for r in movement.animals]).update(
                                    paddock=movement.destination, paddock_since=movement.date,
                                    paddock_movement=movement.id, updated_at=timezone.now())
                            entries.append({'id': str(record_id), 'status': 'updated' if existing else 'created'})
                        results[name] = entries
                        continue
                    if model is DailyMilkProduction:
                        entries = []
                        for record in records:
                            record_id = record.get('id')
                            data = {k: v for k, v in record.items() if k != 'id'}
                            data['farm'] = str(farm_id)
                            serializer = serializer_class(data=data, context={'farm_id': farm_id, 'record_id': record_id})
                            if not serializer.is_valid():
                                errors[name] = [{'id': record_id, 'error': serializer.errors}]
                                raise ValueError('Revisá la producción diaria.')
                            attrs = serializer.validated_data
                            existing = DailyMilkProduction.objects.filter(farm_id=farm_id, date=attrs['date']).first()
                            entry = {'id': str(record_id), 'status': 'updated' if existing else 'created'}
                            if existing:
                                if str(existing.id) != str(record_id):
                                    entry['merged_into'] = str(existing.id)
                                    entry['conflict'] = existing.liters != attrs['liters'] or existing.notes != attrs['notes']
                                existing.liters, existing.notes = attrs['liters'], attrs['notes']
                                existing.save()
                            else:
                                DailyMilkProduction.objects.create(id=record_id, **attrs)
                            entries.append(entry)
                        results[name] = entries
                        continue
                    if model in (AnimalSale, SalePayment, SaleExpense, PasturePayment):
                        entries = []
                        for record in records:
                            record_id = record.get('id')
                            data = {k: v for k, v in record.items() if k != 'id'}
                            data['farm'] = str(farm_id)
                            serializer = serializer_class(data=data, context={'farm_id': farm_id, 'record_id': record_id})
                            if not serializer.is_valid():
                                errors[name] = [{'id': record_id, 'error': serializer.errors}]
                                raise ValueError('Revisá los datos de venta o cobro.')
                            existing = model.objects.filter(pk=record_id).first()
                            if existing:
                                entries.append({'id': str(record_id), 'status': 'updated'})
                            else:
                                obj = model.objects.create(id=record_id, **serializer.validated_data)
                                if model is AnimalSale:
                                    apply_sale(obj)
                                elif model is SaleExpense:
                                    AnimalSale.objects.filter(pk=obj.sale_id).update(updated_at=timezone.now())
                                    refresh_sale_agreements(obj.sale)
                                elif model is PasturePayment:
                                    from apps.livestock.pasture import refresh_pasture_payment
                                    refresh_pasture_payment(obj)
                                entries.append({'id': str(record_id), 'status': 'created'})
                        results[name] = entries
                        continue
                    validated_records = []
                    collection_errors = []
                    for record in records:
                        record_id = record.get("id")
                        if not record_id:
                            collection_errors.append(
                                {"record": record, "error": "Falta el id (UUID) del cliente."}
                            )
                            continue
                        data = {k: v for k, v in record.items() if k != "id"}
                        if model in CATALOG_MODELS:
                            data["farm"] = str(farm_id)
                        serializer = serializer_class(data=data, context={"farm_id": farm_id, "record_id": record_id})
                        if not serializer.is_valid():
                            collection_errors.append(
                                {"id": record_id, "error": serializer.errors}
                            )
                            continue
                        validated = dict(serializer.validated_data)
                        if model in EVENT_MODELS:
                            validated["farm_id"] = farm_id
                        _apply_computed_fields(model, validated)
                        validated_records.append(
                            (str(record_id), validated, record.get("updated_at"))
                        )

                    if collection_errors:
                        errors[name] = collection_errors
                        raise ValueError(f"Errores de validación en {name}.")

                    if model is AnimalAgreement:
                        active_ids = set()
                        for _, validated, _ in validated_records:
                            if validated.get('status', 'active') != 'active':
                                continue
                            ids = {row['animal'] for row in validated['animals']}
                            if active_ids.intersection(ids):
                                raise ValueError('Un animal no puede estar en dos acuerdos en curso del mismo envío.')
                            active_ids.update(ids)

                    if not validated_records:
                        continue

                    record_ids = [rid for rid, _, _ in validated_records]
                    existing_rows = {
                        str(row["id"]): row
                        for row in model.objects.filter(id__in=record_ids).values(
                            "id", "farm_id", "updated_at"
                        )
                    }
                    for rid in record_ids:
                        row = existing_rows.get(rid)
                        if row and row["farm_id"] != farm_id:
                            raise ValueError(
                                f"El registro {rid} pertenece a otra finca."
                            )

                    animal_status = {}
                    if model in EVENT_MODELS:
                        animal_ids = {v["animal"].id for _, v, _ in validated_records}
                        animal_status = {
                            str(a.id): a.status
                            for a in Animal.objects.filter(id__in=animal_ids).only(
                                "id", "status"
                            )
                        }

                    milking_merges = {}
                    if model is Milking:
                        keys = {
                            (v["animal"].id, v["date"], v["shift"])
                            for rid, v, _ in validated_records
                            if rid not in existing_rows
                        }
                        if keys:
                            candidates = Milking.objects.filter(
                                animal_id__in=[k[0] for k in keys],
                                date__in=[k[1] for k in keys],
                            )
                            for m in candidates:
                                milking_merges[(m.animal_id, m.date, m.shift)] = m

                    to_create = []
                    to_update = []
                    update_fields = set()
                    entries = []
                    now = timezone.now()
                    batch_milking_keys = {}
                    for rid, validated, client_updated_at in validated_records:
                        if model is Milking and rid not in existing_rows:
                            key = (
                                validated["animal"].id,
                                validated["date"],
                                validated["shift"],
                            )
                            existing_milking = milking_merges.get(key)
                            if existing_milking is not None:
                                existing_milking.liters = validated["liters"]
                                existing_milking.save()
                                entries.append(
                                    {
                                        "id": rid,
                                        "status": "updated",
                                        "merged_into": str(existing_milking.id),
                                    }
                                )
                                continue
                            pending_obj = batch_milking_keys.get(key)
                            if pending_obj is not None:
                                pending_obj.liters = validated["liters"]
                                entries.append(
                                    {
                                        "id": rid,
                                        "status": "updated",
                                        "merged_into": str(pending_obj.id),
                                    }
                                )
                                continue

                        obj_data = dict(validated)
                        obj_data["updated_at"] = now
                        obj = model(id=rid, **obj_data)
                        entry = {"id": rid, "status": None}
                        if rid in existing_rows:
                            to_update.append(obj)
                            update_fields.update(
                                k for k in obj_data.keys() if k != "farm_id"
                            )
                            entry["status"] = "updated"
                            if client_updated_at:
                                client_ts = parse_datetime(str(client_updated_at))
                                server_ts = existing_rows[rid]["updated_at"]
                                if client_ts and server_ts and server_ts > client_ts:
                                    entry["conflict"] = True
                        else:
                            to_create.append(obj)
                            entry["status"] = "created"
                            if model is Milking:
                                batch_milking_keys[key] = obj
                        if (
                            model in EVENT_MODELS
                            and animal_status.get(str(validated["animal"].id))
                            != Animal.Status.ACTIVE
                        ):
                            entry["historical_warning"] = True
                        entries.append(entry)

                    if to_create:
                        model.objects.bulk_create(to_create)
                    if to_update:
                        model.objects.bulk_update(
                            to_update, fields=sorted(update_fields)
                        )

                    results[name] = entries
                if any(name in authorized for name in ('agreements','sales','weighings','agreement_withdrawals')):
                    from apps.production.linked_weights import reconcile_weights
                    reconcile_weights(farm_id)
        except ValueError as exc:
            return Response(
                {"detail": str(exc), "errors": errors},
                status=status.HTTP_400_BAD_REQUEST,
            )
        except IntegrityError as exc:
            return Response(
                {"detail": f"Conflicto de datos: {exc}", "errors": errors},
                status=status.HTTP_400_BAD_REQUEST,
            )

        return Response({"results": results}, status=status.HTTP_200_OK)
