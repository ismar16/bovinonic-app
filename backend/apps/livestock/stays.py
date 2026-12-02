"""Physical membership, kept separate from the immutable agreement history."""


def withdrawn_ids(agreement):
    return {str(pk) for pk in agreement.withdrawals.values_list('animal_id', flat=True)}


def present_ids(agreement):
    from .models import AnimalSale
    sold = {row['animal'] for sale in AnimalSale.objects.filter(farm_id=agreement.farm_id)
            for row in sale.lines if row.get('agreement') == str(agreement.id)}
    return {row['animal'] for row in agreement.animals} - withdrawn_ids(agreement) - sold
