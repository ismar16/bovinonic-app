from django.urls import path

from .views_auth import LoginView, LogoutView, MeView, RefreshView
from .views_manage import FarmUsersView
from .views_sync import SyncBatchView, SyncPullView, SyncStateView
from .views_sales import FinancialReceiptView
from .views import ReleaseView

urlpatterns = [
    path('release', ReleaseView.as_view()),
    path("auth/login", LoginView.as_view()),
    path("auth/refresh", RefreshView.as_view()),
    path("auth/logout", LogoutView.as_view()),
    path("auth/me", MeView.as_view()),
    path("sync/pull", SyncPullView.as_view()),
    path("sync/state", SyncStateView.as_view()),
    path("sync/batch", SyncBatchView.as_view()),
    path("manage/users", FarmUsersView.as_view()),
    path('sales/receipt', FinancialReceiptView.as_view()),
]
