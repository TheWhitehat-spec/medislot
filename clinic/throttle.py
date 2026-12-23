"""Small failure counter that slows password and patient-ID guessing."""
from django.core.cache import cache

LIMIT, WINDOW = 5, 15 * 60


def _key(scope, subject):
    return f'fail:{scope}:{subject}'


def is_blocked(scope, subject):
    return cache.get(_key(scope, subject), 0) >= LIMIT


def record_failure(scope, subject):
    key = _key(scope, subject)
    if not cache.add(key, 1, WINDOW):
        try:
            cache.incr(key)
        except ValueError:
            cache.set(key, 1, WINDOW)


def clear(scope, subject):
    cache.delete(_key(scope, subject))
