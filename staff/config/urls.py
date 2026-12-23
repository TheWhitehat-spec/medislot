from django.contrib import admin
from django.urls import include, path
from django.views.generic import RedirectView

urlpatterns = [
    # One login page for all staff, with the same limit on wrong passwords.
    path('admin/login/', RedirectView.as_view(pattern_name='staff_login', query_string=True)),
    path('admin/', admin.site.urls),
    path('', include('clinic.urls')),
]
