from rest_framework.permissions import AllowAny
from rest_framework.response import Response
from rest_framework.views import APIView


class ReleaseView(APIView):
    """Public deployment marker; returns no farm data and does not access the database."""
    authentication_classes = []
    permission_classes = [AllowAny]

    def get(self, request):
        return Response({'release': 'agreement-withdrawals-v2'}, headers={'Cache-Control': 'no-store'})
