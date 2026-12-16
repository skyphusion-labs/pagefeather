#include <errno.h>
#include <stddef.h>

struct servent;
struct protoent;

// The local fixture has no POSIX services database.
struct servent *getservbyname(const char *name, const char *proto)
{
    errno = ENOTSUP;
    return NULL;
}

struct servent *getservbyport(int port, const char *proto)
{
    errno = ENOTSUP;
    return NULL;
}

struct protoent *getprotobyname(const char *name)
{
    errno = ENOTSUP;
    return NULL;
}
