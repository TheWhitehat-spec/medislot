"""Who may open what."""
from functools import wraps

from django.contrib.auth.decorators import login_required
from django.core.exceptions import PermissionDenied
from django.views.decorators.cache import never_cache

from .models import Payment, User

R = User.Role

# Which counter collects which kind of payment.
COUNTER = {Payment.Purpose.CONSULTATION: R.RECEPTION, Payment.Purpose.LAB: R.LAB, Payment.Purpose.PHARMACY: R.PHARMACY}


def staff_only(*roles):
    def decorate(view):
        @wraps(view)
        @login_required(login_url='staff_login')
        @never_cache
        def wrapped(request, *args, **kwargs):
            if request.user.role not in roles:
                raise PermissionDenied
            return view(request, *args, **kwargs)
        return wrapped
    return decorate


def at_counter(user, purpose):
    return user.is_authenticated and user.role == COUNTER[purpose]
