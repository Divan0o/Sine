// Dedicated signed helper for Sine workbench agent control over a local Unix socket.
// Modes:
//   (no args) : transparent bounded full-duplex newline-JSON relay (<= 65536 UTF-8 bytes/frame)
//   --peer    : validate connected AF_UNIX peer on fd 0 against this exact signed binary
//
// No secrets in argv/env/logs, no child spawning, no agent commands or permission scope.
#define __STDC_WANT_LIB_EXT1__ 1

#include <CoreFoundation/CoreFoundation.h>
#include <Security/Security.h>
#include <errno.h>
#include <fcntl.h>
#include <limits.h>
#include <mach-o/dyld.h>
#include <mach/message.h>
#include <poll.h>
#include <pwd.h>
#include <signal.h>
#include <stdint.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include <sys/socket.h>
#include <sys/stat.h>
#include <sys/un.h>
#include <unistd.h>

#define DAEMON_REL_DIR "Library/Application Support/Divano Desk T3/sine-daemon"
#define SOCKET_LEAF "agent.sock"
#define MAX_FRAME_BYTES 65536u
#define FRAME_BUF_SIZE (MAX_FRAME_BYTES + 1u)
#define CONNECT_TIMEOUT_MS 5000
#define PEER_TIMEOUT_SEC 5

_Static_assert(sizeof(audit_token_t) == 8u * sizeof(unsigned int), "unexpected audit_token_t layout");

typedef struct {
    unsigned char rx[FRAME_BUF_SIZE];
    size_t rx_len;
    unsigned char tx[FRAME_BUF_SIZE];
    size_t tx_off;
    size_t tx_len;
    int rx_eof;
    int src_fd;
    int dst_fd;
} RelayDir;

typedef struct {
    char real_path[PATH_MAX];
    struct stat st;
    CFDataRef unique;
    CFArrayRef cdhashes;
    CFStringRef identifier;
    CFStringRef team_id;
    uint32_t flags;
} BinaryIdentity;

static void clear_identity(BinaryIdentity *id) {
    if (!id) return;
    if (id->unique) {
        CFRelease(id->unique);
        id->unique = NULL;
    }
    if (id->cdhashes) {
        CFRelease(id->cdhashes);
        id->cdhashes = NULL;
    }
    if (id->identifier) {
        CFRelease(id->identifier);
        id->identifier = NULL;
    }
    if (id->team_id) {
        CFRelease(id->team_id);
        id->team_id = NULL;
    }
    memset_s(id->real_path, sizeof(id->real_path), 0, sizeof(id->real_path));
    id->flags = 0;
}

static int valid_utf8_frame(const unsigned char *buf, size_t len) {
    size_t i = 0;
    while (i < len) {
        unsigned char b0 = buf[i];
        if (b0 == 0x00u) return 0;
        if (b0 <= 0x7Fu) {
            i += 1u;
        } else if (b0 >= 0xC2u && b0 <= 0xDFu) {
            if (i + 1u >= len) return 0;
            if ((buf[i + 1u] & 0xC0u) != 0x80u) return 0;
            i += 2u;
        } else if (b0 == 0xE0u) {
            if (i + 2u >= len) return 0;
            unsigned char b1 = buf[i + 1u];
            unsigned char b2 = buf[i + 2u];
            if (b1 < 0xA0u || b1 > 0xBFu || (b2 & 0xC0u) != 0x80u) return 0;
            i += 3u;
        } else if ((b0 >= 0xE1u && b0 <= 0xECu) || (b0 >= 0xEEu && b0 <= 0xEFu)) {
            if (i + 2u >= len) return 0;
            if ((buf[i + 1u] & 0xC0u) != 0x80u || (buf[i + 2u] & 0xC0u) != 0x80u) return 0;
            i += 3u;
        } else if (b0 == 0xEDu) {
            if (i + 2u >= len) return 0;
            unsigned char b1 = buf[i + 1u];
            unsigned char b2 = buf[i + 2u];
            if (b1 < 0x80u || b1 > 0x9Fu || (b2 & 0xC0u) != 0x80u) return 0;
            i += 3u;
        } else if (b0 == 0xF0u) {
            if (i + 3u >= len) return 0;
            unsigned char b1 = buf[i + 1u];
            unsigned char b2 = buf[i + 2u];
            unsigned char b3 = buf[i + 3u];
            if (b1 < 0x90u || b1 > 0xBFu || (b2 & 0xC0u) != 0x80u || (b3 & 0xC0u) != 0x80u) return 0;
            i += 4u;
        } else if (b0 >= 0xF1u && b0 <= 0xF3u) {
            if (i + 3u >= len) return 0;
            if ((buf[i + 1u] & 0xC0u) != 0x80u || (buf[i + 2u] & 0xC0u) != 0x80u ||
                (buf[i + 3u] & 0xC0u) != 0x80u) {
                return 0;
            }
            i += 4u;
        } else if (b0 == 0xF4u) {
            if (i + 3u >= len) return 0;
            unsigned char b1 = buf[i + 1u];
            unsigned char b2 = buf[i + 2u];
            unsigned char b3 = buf[i + 3u];
            if (b1 < 0x80u || b1 > 0x8Fu || (b2 & 0xC0u) != 0x80u || (b3 & 0xC0u) != 0x80u) return 0;
            i += 4u;
        } else {
            return 0;
        }
    }
    return 1;
}

static int cfdata_equal(CFDataRef a, CFDataRef b) {
    if (!a || !b) return 0;
    CFIndex len_a = CFDataGetLength(a);
    CFIndex len_b = CFDataGetLength(b);
    if (len_a <= 0 || len_a != len_b) return 0;
    const UInt8 *pa = CFDataGetBytePtr(a);
    const UInt8 *pb = CFDataGetBytePtr(b);
    if (!pa || !pb) return 0;
    unsigned char diff = 0;
    for (CFIndex i = 0; i < len_a; i++) {
        diff |= (unsigned char)(pa[i] ^ pb[i]);
    }
    return diff == 0;
}

static int cfdata_array_equal(CFArrayRef a, CFArrayRef b) {
    if (!a || !b) return 0;
    CFIndex count_a = CFArrayGetCount(a);
    CFIndex count_b = CFArrayGetCount(b);
    if (count_a <= 0 || count_a != count_b) return 0;
    for (CFIndex i = 0; i < count_a; i++) {
        CFTypeRef ea = CFArrayGetValueAtIndex(a, i);
        CFTypeRef eb = CFArrayGetValueAtIndex(b, i);
        if (!ea || !eb || CFGetTypeID(ea) != CFDataGetTypeID() || CFGetTypeID(eb) != CFDataGetTypeID()) {
            return 0;
        }
        if (!cfdata_equal((CFDataRef)ea, (CFDataRef)eb)) return 0;
    }
    return 1;
}

static int url_to_real_path(CFURLRef url, char out[PATH_MAX]) {
    if (!url) return 0;
    char raw[PATH_MAX];
    if (!CFURLGetFileSystemRepresentation(url, true, (UInt8 *)raw, (CFIndex)sizeof(raw))) return 0;
    if (raw[0] != '/' || !realpath(raw, out)) return 0;
    return out[0] == '/';
}

static int extract_identity(SecStaticCodeRef static_code, const char *expected_real, BinaryIdentity *out) {
    CFURLRef code_url = NULL;
    CFDictionaryRef info = NULL;
    char code_path[PATH_MAX];
    char main_real[PATH_MAX];
    int ok = 0;

    memset(out, 0, sizeof(*out));
    if (!static_code) goto cleanup;

    if (SecCodeCopyPath(static_code, kSecCSDefaultFlags, &code_url) != errSecSuccess || !code_url) {
        goto cleanup;
    }
    if (!CFURLGetFileSystemRepresentation(code_url, true, (UInt8 *)code_path, (CFIndex)sizeof(code_path))) {
        goto cleanup;
    }
    if (code_path[0] != '/' || !realpath(code_path, out->real_path)) goto cleanup;
    if (expected_real && strcmp(out->real_path, expected_real) != 0) goto cleanup;
    if (lstat(code_path, &out->st) != 0 || !S_ISREG(out->st.st_mode)) goto cleanup;

    if (SecCodeCopySigningInformation(static_code, kSecCSSigningInformation, &info) != errSecSuccess || !info) {
        goto cleanup;
    }

    CFTypeRef unique_val = CFDictionaryGetValue(info, kSecCodeInfoUnique);
    if (!unique_val || CFGetTypeID(unique_val) != CFDataGetTypeID()) goto cleanup;
    CFIndex unique_len = CFDataGetLength((CFDataRef)unique_val);
    if (unique_len < 20 || unique_len > 64) goto cleanup;

    CFTypeRef hashes_val = CFDictionaryGetValue(info, kSecCodeInfoCdHashes);
    if (!hashes_val || CFGetTypeID(hashes_val) != CFArrayGetTypeID()) goto cleanup;
    CFIndex hash_count = CFArrayGetCount((CFArrayRef)hashes_val);
    if (hash_count <= 0) goto cleanup;
    for (CFIndex i = 0; i < hash_count; i++) {
        CFTypeRef elem = CFArrayGetValueAtIndex((CFArrayRef)hashes_val, i);
        if (!elem || CFGetTypeID(elem) != CFDataGetTypeID()) goto cleanup;
        CFIndex elem_len = CFDataGetLength((CFDataRef)elem);
        if (elem_len < 20 || elem_len > 64) goto cleanup;
    }

    CFTypeRef id_val = CFDictionaryGetValue(info, kSecCodeInfoIdentifier);
    if (!id_val || CFGetTypeID(id_val) != CFStringGetTypeID()) goto cleanup;
    if (CFStringGetLength((CFStringRef)id_val) <= 0) goto cleanup;

    CFTypeRef team_val = CFDictionaryGetValue(info, kSecCodeInfoTeamIdentifier);
    if (team_val && CFGetTypeID(team_val) != CFStringGetTypeID()) goto cleanup;

    CFTypeRef flags_val = CFDictionaryGetValue(info, kSecCodeInfoFlags);
    if (!flags_val || CFGetTypeID(flags_val) != CFNumberGetTypeID()) goto cleanup;
    int64_t flags64 = -1;
    if (!CFNumberGetValue((CFNumberRef)flags_val, kCFNumberSInt64Type, &flags64)) goto cleanup;
    if (flags64 < 0 || flags64 > (int64_t)UINT32_MAX) goto cleanup;

    CFTypeRef main_val = CFDictionaryGetValue(info, kSecCodeInfoMainExecutable);
    if (!main_val || CFGetTypeID(main_val) != CFURLGetTypeID()) goto cleanup;
    if (!url_to_real_path((CFURLRef)main_val, main_real)) goto cleanup;
    if (strcmp(main_real, out->real_path) != 0) goto cleanup;

    out->unique = (CFDataRef)CFRetain(unique_val);
    out->cdhashes = (CFArrayRef)CFRetain(hashes_val);
    out->identifier = (CFStringRef)CFRetain(id_val);
    if (team_val) out->team_id = (CFStringRef)CFRetain(team_val);
    out->flags = (uint32_t)flags64;
    ok = 1;

cleanup:
    if (info) CFRelease(info);
    if (code_url) CFRelease(code_url);
    if (!ok) clear_identity(out);
    return ok;
}

static int identities_match(const BinaryIdentity *self_id, const BinaryIdentity *peer_id) {
    if (!self_id || !peer_id) return 0;
    if (strcmp(self_id->real_path, peer_id->real_path) != 0) return 0;
    if (self_id->st.st_dev != peer_id->st.st_dev || self_id->st.st_ino != peer_id->st.st_ino ||
        self_id->st.st_size != peer_id->st.st_size) {
        return 0;
    }
    if (!cfdata_equal(self_id->unique, peer_id->unique)) return 0;
    if (!cfdata_array_equal(self_id->cdhashes, peer_id->cdhashes)) return 0;
    if (!CFEqual(self_id->identifier, peer_id->identifier)) return 0;
    if ((self_id->team_id == NULL) != (peer_id->team_id == NULL)) return 0;
    if (self_id->team_id && !CFEqual(self_id->team_id, peer_id->team_id)) return 0;
    if (self_id->flags != peer_id->flags) return 0;
    return 1;
}

static SecRequirementRef create_cdhash_requirement(CFDataRef cdhash) {
    if (!cdhash) return NULL;
    CFIndex len = CFDataGetLength(cdhash);
    if (len < 20 || len > 64) return NULL;
    const UInt8 *bytes = CFDataGetBytePtr(cdhash);
    if (!bytes) return NULL;

    static const char hex[] = "0123456789abcdef";
    char req_buf[160];
    size_t pos = 0;
    const char prefix[] = "cdhash H\"";
    memcpy(req_buf, prefix, sizeof(prefix) - 1u);
    pos = sizeof(prefix) - 1u;
    if (pos + (size_t)len * 2u + 2u > sizeof(req_buf)) return NULL;
    for (CFIndex i = 0; i < len; i++) {
        req_buf[pos++] = hex[(bytes[i] >> 4) & 0x0Fu];
        req_buf[pos++] = hex[bytes[i] & 0x0Fu];
    }
    req_buf[pos++] = '"';
    req_buf[pos] = '\0';

    CFStringRef req_str = CFStringCreateWithCString(kCFAllocatorDefault, req_buf, kCFStringEncodingASCII);
    if (!req_str) return NULL;
    SecRequirementRef req = NULL;
    OSStatus status = SecRequirementCreateWithString(req_str, kSecCSDefaultFlags, &req);
    CFRelease(req_str);
    if (status != errSecSuccess || !req) {
        if (req) CFRelease(req);
        return NULL;
    }
    return req;
}

static int validate_guest_code(
    SecCodeRef guest_code,
    SecCSFlags validate_flags,
    SecRequirementRef req,
    const BinaryIdentity *self_id
) {
    SecStaticCodeRef guest_static = NULL;
    BinaryIdentity guest_id;
    int ok = 0;

    memset(&guest_id, 0, sizeof(guest_id));
    if (!guest_code || !req || !self_id) goto cleanup;

    if (SecCodeCheckValidity(guest_code, kSecCSDefaultFlags, req) != errSecSuccess) goto cleanup;
    if (SecCodeCopyStaticCode(guest_code, kSecCSDefaultFlags, &guest_static) != errSecSuccess || !guest_static) {
        goto cleanup;
    }
    if (SecStaticCodeCheckValidity(guest_static, validate_flags, req) != errSecSuccess) goto cleanup;
    if (!extract_identity(guest_static, self_id->real_path, &guest_id)) goto cleanup;
    if (!identities_match(self_id, &guest_id)) goto cleanup;
    ok = 1;

cleanup:
    clear_identity(&guest_id);
    if (guest_static) CFRelease(guest_static);
    return ok;
}

static int copy_guest_by_audit(const audit_token_t *token, SecCodeRef *out_code) {
    CFDataRef audit_data = NULL;
    CFDictionaryRef attrs = NULL;
    int ok = 0;

    audit_data = CFDataCreate(kCFAllocatorDefault, (const UInt8 *)token, (CFIndex)sizeof(*token));
    if (!audit_data) goto cleanup;
    const void *keys[1] = { kSecGuestAttributeAudit };
    const void *vals[1] = { audit_data };
    attrs = CFDictionaryCreate(
        kCFAllocatorDefault,
        keys,
        vals,
        1,
        &kCFTypeDictionaryKeyCallBacks,
        &kCFTypeDictionaryValueCallBacks
    );
    if (!attrs) goto cleanup;
    if (SecCodeCopyGuestWithAttributes(NULL, attrs, kSecCSDefaultFlags, out_code) == errSecSuccess &&
        *out_code != NULL) {
        ok = 1;
    }

cleanup:
    if (attrs) CFRelease(attrs);
    if (audit_data) CFRelease(audit_data);
    return ok;
}

static int copy_guest_by_pid(pid_t pid, SecCodeRef *out_code) {
    CFNumberRef pid_num = NULL;
    CFDictionaryRef attrs = NULL;
    int pid_int = (int)pid;
    int ok = 0;

    pid_num = CFNumberCreate(kCFAllocatorDefault, kCFNumberIntType, &pid_int);
    if (!pid_num) goto cleanup;
    const void *keys[1] = { kSecGuestAttributePid };
    const void *vals[1] = { pid_num };
    attrs = CFDictionaryCreate(
        kCFAllocatorDefault,
        keys,
        vals,
        1,
        &kCFTypeDictionaryKeyCallBacks,
        &kCFTypeDictionaryValueCallBacks
    );
    if (!attrs) goto cleanup;
    if (SecCodeCopyGuestWithAttributes(NULL, attrs, kSecCSDefaultFlags, out_code) == errSecSuccess &&
        *out_code != NULL) {
        ok = 1;
    }

cleanup:
    if (attrs) CFRelease(attrs);
    if (pid_num) CFRelease(pid_num);
    return ok;
}

static int write_all_blocking(int fd, const char *buf, size_t len) {
    while (len > 0) {
        ssize_t n = write(fd, buf, len);
        if (n < 0) {
            if (errno == EINTR) continue;
            return 0;
        }
        if (n == 0) return 0;
        buf += n;
        len -= (size_t)n;
    }
    return 1;
}

static int peer_mode(void) {
    const int fd = 3;
    uid_t my_uid = getuid();
    uid_t my_euid = geteuid();
    if (my_uid != my_euid) return 1;

    struct stat sock_st;
    if (fstat(fd, &sock_st) != 0 || !S_ISSOCK(sock_st.st_mode)) return 1;

    int sock_type = 0;
    socklen_t sock_type_len = sizeof(sock_type);
    if (getsockopt(fd, SOL_SOCKET, SO_TYPE, &sock_type, &sock_type_len) != 0 ||
        sock_type_len != sizeof(sock_type) || sock_type != SOCK_STREAM) {
        return 1;
    }

    struct sockaddr_storage ss;
    socklen_t ss_len = sizeof(ss);
    memset(&ss, 0, sizeof(ss));
    if (getsockname(fd, (struct sockaddr *)&ss, &ss_len) != 0 ||
        ss_len < (socklen_t)sizeof(sa_family_t) || ss.ss_family != AF_UNIX) {
        return 1;
    }

    uid_t peer_uid = (uid_t)-1;
    gid_t peer_gid = (gid_t)-1;
    if (getpeereid(fd, &peer_uid, &peer_gid) != 0 || peer_uid != my_euid) return 1;

    pid_t peer_pid = -1;
    socklen_t pid_len = sizeof(peer_pid);
    if (getsockopt(fd, SOL_LOCAL, LOCAL_PEERPID, &peer_pid, &pid_len) != 0 ||
        pid_len != sizeof(peer_pid) || peer_pid <= 0) {
        return 1;
    }

    pid_t peer_epid = -1;
    socklen_t epid_len = sizeof(peer_epid);
    if (getsockopt(fd, SOL_LOCAL, LOCAL_PEEREPID, &peer_epid, &epid_len) != 0 ||
        epid_len != sizeof(peer_epid) || peer_epid != peer_pid) {
        return 1;
    }

    audit_token_t token;
    socklen_t token_len = sizeof(token);
    memset(&token, 0, sizeof(token));
    if (getsockopt(fd, SOL_LOCAL, LOCAL_PEERTOKEN, &token, &token_len) != 0 ||
        token_len != sizeof(token)) {
        return 1;
    }

    // Fail closed on any discrepancy between peer credentials, PID, and audit token.
    if (token.val[1] != (unsigned int)peer_uid || token.val[5] != (unsigned int)peer_pid) {
        return 1;
    }

    char exec_raw[PATH_MAX];
    char exec_real[PATH_MAX];
    uint32_t exec_size = (uint32_t)sizeof(exec_raw);
    if (_NSGetExecutablePath(exec_raw, &exec_size) != 0) return 1;
    if (!realpath(exec_raw, exec_real) || exec_real[0] != '/') return 1;

    const SecCSFlags validate_flags =
        (SecCSFlags)(kSecCSStrictValidate | kSecCSCheckAllArchitectures | kSecCSCheckNestedCode);

    SecCodeRef self_code = NULL;
    SecStaticCodeRef self_static = NULL;
    SecRequirementRef cdhash_req = NULL;
    SecCodeRef peer_code_audit = NULL;
    SecCodeRef peer_code_pid = NULL;
    BinaryIdentity self_id;
    int ok = 0;

    memset(&self_id, 0, sizeof(self_id));

    if (SecCodeCopySelf(kSecCSDefaultFlags, &self_code) != errSecSuccess || !self_code) goto cleanup;
    if (SecCodeCheckValidity(self_code, kSecCSDefaultFlags, NULL) != errSecSuccess) goto cleanup;
    if (SecCodeCopyStaticCode(self_code, kSecCSDefaultFlags, &self_static) != errSecSuccess || !self_static) {
        goto cleanup;
    }
    if (SecStaticCodeCheckValidity(self_static, validate_flags, NULL) != errSecSuccess) goto cleanup;
    if (!extract_identity(self_static, exec_real, &self_id)) goto cleanup;

    cdhash_req = create_cdhash_requirement(self_id.unique);
    if (!cdhash_req) goto cleanup;
    if (SecStaticCodeCheckValidity(self_static, validate_flags, cdhash_req) != errSecSuccess) goto cleanup;
    if (SecCodeCheckValidity(self_code, kSecCSDefaultFlags, cdhash_req) != errSecSuccess) goto cleanup;

    if (!copy_guest_by_audit(&token, &peer_code_audit)) goto cleanup;
    if (!validate_guest_code(peer_code_audit, validate_flags, cdhash_req, &self_id)) goto cleanup;

    if (!copy_guest_by_pid(peer_pid, &peer_code_pid)) goto cleanup;
    if (!validate_guest_code(peer_code_pid, validate_flags, cdhash_req, &self_id)) goto cleanup;

    ok = 1;

cleanup:
    if (peer_code_pid) CFRelease(peer_code_pid);
    if (peer_code_audit) CFRelease(peer_code_audit);
    if (cdhash_req) CFRelease(cdhash_req);
    clear_identity(&self_id);
    if (self_static) CFRelease(self_static);
    if (self_code) CFRelease(self_code);

    if (!ok) return 1;

    char out[32];
    int n = snprintf(out, sizeof(out), "%u\n", (unsigned)peer_uid);
    if (n <= 0 || (size_t)n >= sizeof(out)) return 1;
    return write_all_blocking(STDOUT_FILENO, out, (size_t)n) ? 0 : 1;
}

static int get_os_home(uid_t uid, char *out, size_t out_size) {
    long sys_max = sysconf(_SC_GETPW_R_SIZE_MAX);
    size_t buf_size = (sys_max > 0 && sys_max <= 65536) ? (size_t)sys_max : 16384u;
    char *buf = NULL;
    struct passwd pw;
    struct passwd *result = NULL;
    int ok = 0;

    for (;;) {
        char *tmp = realloc(buf, buf_size);
        if (!tmp) break;
        buf = tmp;
        result = NULL;
        int rc = getpwuid_r(uid, &pw, buf, buf_size, &result);
        if (rc == 0) {
            if (result != &pw || pw.pw_uid != uid || !pw.pw_dir || pw.pw_dir[0] != '/') break;
            size_t len = strlen(pw.pw_dir);
            while (len > 1u && pw.pw_dir[len - 1u] == '/') len--;
            if (len == 0 || len >= out_size) break;
            memcpy(out, pw.pw_dir, len);
            out[len] = '\0';
            ok = 1;
            break;
        }
        if (rc != ERANGE || buf_size >= 65536u) break;
        buf_size *= 2u;
        if (buf_size > 65536u) buf_size = 65536u;
    }

    if (buf) {
        memset_s(buf, buf_size, 0, buf_size);
        free(buf);
    }
    return ok;
}

static int open_private_dir(const char *path, uid_t uid, struct stat *out_st) {
    int fd = open(path, O_RDONLY | O_DIRECTORY | O_NOFOLLOW | O_CLOEXEC);
    if (fd < 0) return -1;
    if (fstat(fd, out_st) != 0 || !S_ISDIR(out_st->st_mode) ||
        out_st->st_uid != uid || (out_st->st_mode & 07777) != 0700) {
        close(fd);
        return -1;
    }
    return fd;
}

static int connect_daemon_socket(void) {
    uid_t uid = getuid();
    if (uid != geteuid()) return -1;

    char home[PATH_MAX];
    char root[PATH_MAX];
    char fallback_dir[sizeof(((struct sockaddr_un *)0)->sun_path)];
    struct sockaddr_un addr;
    struct stat root_st;
    struct stat sock_st;
    struct stat sock_st_after;
    int root_fd = -1;
    int dir_fd = -1;
    int sock_fd = -1;
    int ok = 0;

    memset(&addr, 0, sizeof(addr));
    addr.sun_family = AF_UNIX;

    if (!get_os_home(uid, home, sizeof(home))) goto cleanup;
#ifdef SINE_TEST_HOME
    if (strlcpy(home,SINE_TEST_HOME,sizeof(home)) >= sizeof(home)) goto cleanup;
#endif

    int n = (strcmp(home, "/") == 0)
        ? snprintf(root, sizeof(root), "/%s", DAEMON_REL_DIR)
        : snprintf(root, sizeof(root), "%s/%s", home, DAEMON_REL_DIR);
    if (n <= 0 || (size_t)n >= sizeof(root)) goto cleanup;

    root_fd = open_private_dir(root, uid, &root_st);
    if (root_fd < 0) goto cleanup;

    n = snprintf(addr.sun_path, sizeof(addr.sun_path), "%s/%s", root, SOCKET_LEAF);
    if (n <= 0) goto cleanup;

    if ((size_t)n >= sizeof(addr.sun_path)) {
        struct stat tmp_st;
        if (lstat("/private/tmp", &tmp_st) != 0 || !S_ISDIR(tmp_st.st_mode) ||
            tmp_st.st_uid != 0 || (tmp_st.st_mode & 01000) != 01000) {
            goto cleanup;
        }
        n = snprintf(
            fallback_dir,
            sizeof(fallback_dir),
            "/private/tmp/sine-%u-%llu-%llu",
            (unsigned)uid,
            (unsigned long long)root_st.st_dev,
            (unsigned long long)root_st.st_ino
        );
        if (n <= 0 || (size_t)n >= sizeof(fallback_dir)) goto cleanup;

        dir_fd = open_private_dir(fallback_dir, uid, &tmp_st);
        if (dir_fd < 0) goto cleanup;

        n = snprintf(addr.sun_path, sizeof(addr.sun_path), "%s/%s", fallback_dir, SOCKET_LEAF);
        if (n <= 0 || (size_t)n >= sizeof(addr.sun_path)) goto cleanup;
    } else {
        dir_fd = root_fd;
        root_fd = -1;
    }

    if (fstatat(dir_fd, SOCKET_LEAF, &sock_st, AT_SYMLINK_NOFOLLOW) != 0 ||
        !S_ISSOCK(sock_st.st_mode) || sock_st.st_uid != uid ||
        (sock_st.st_mode & 07777) != 0600) {
        goto cleanup;
    }

    sock_fd = socket(AF_UNIX, SOCK_STREAM, 0);
    if (sock_fd < 0) goto cleanup;
    int fl = fcntl(sock_fd, F_GETFL, 0);
    if (fl < 0 || fcntl(sock_fd, F_SETFL, fl | O_NONBLOCK) < 0) goto cleanup;
    (void)fcntl(sock_fd, F_SETFD, FD_CLOEXEC);

    int rc = connect(sock_fd, (struct sockaddr *)&addr, sizeof(addr));
    if (rc != 0) {
        if (errno != EINPROGRESS) goto cleanup;
        struct pollfd pfd = { .fd = sock_fd, .events = POLLOUT, .revents = 0 };
        for (;;) {
            int pr = poll(&pfd, 1, CONNECT_TIMEOUT_MS);
            if (pr < 0) {
                if (errno == EINTR) continue;
                goto cleanup;
            }
            if (pr == 0) goto cleanup;
            break;
        }
        int so_err = 0;
        socklen_t so_len = sizeof(so_err);
        if (getsockopt(sock_fd, SOL_SOCKET, SO_ERROR, &so_err, &so_len) != 0 ||
            so_len != sizeof(so_err) || so_err != 0) {
            goto cleanup;
        }
    }

    if (fstatat(dir_fd, SOCKET_LEAF, &sock_st_after, AT_SYMLINK_NOFOLLOW) != 0 ||
        !S_ISSOCK(sock_st_after.st_mode) || sock_st_after.st_uid != uid ||
        (sock_st_after.st_mode & 07777) != 0600 ||
        sock_st_after.st_dev != sock_st.st_dev || sock_st_after.st_ino != sock_st.st_ino) {
        goto cleanup;
    }

    uid_t server_uid = (uid_t)-1;
    gid_t server_gid = (gid_t)-1;
    if (getpeereid(sock_fd, &server_uid, &server_gid) != 0 || server_uid != uid) goto cleanup;

    audit_token_t server_token;
    socklen_t server_token_len = sizeof(server_token);
    memset(&server_token, 0, sizeof(server_token));
    if (getsockopt(sock_fd, SOL_LOCAL, LOCAL_PEERTOKEN, &server_token, &server_token_len) == 0 &&
        server_token_len == sizeof(server_token) && server_token.val[1] != (unsigned int)uid) {
        goto cleanup;
    }

    ok = 1;

cleanup:
    if (dir_fd >= 0) close(dir_fd);
    if (root_fd >= 0) close(root_fd);
    if (!ok && sock_fd >= 0) {
        close(sock_fd);
        sock_fd = -1;
    }
    return sock_fd;
}

static int pump_dir(RelayDir *d) {
    if (d->tx_off == d->tx_len && d->rx_len > 0) {
        unsigned char *nl = memchr(d->rx, '\n', d->rx_len);
        if (nl) {
            size_t payload_len = (size_t)(nl - d->rx);
            if (payload_len > MAX_FRAME_BYTES) return 0;
            if (!valid_utf8_frame(d->rx, payload_len)) return 0;
            size_t frame_len = payload_len + 1u;
            memcpy(d->tx, d->rx, frame_len);
            d->tx_off = 0;
            d->tx_len = frame_len;
            size_t rem = d->rx_len - frame_len;
            if (rem > 0) memmove(d->rx, d->rx + frame_len, rem);
            d->rx_len = rem;
        } else if (d->rx_len > MAX_FRAME_BYTES) {
            return 0;
        } else if (d->rx_eof) {
            // Partial frame without terminating newline at EOF: fail closed.
            return 0;
        }
    }
    return 1;
}

static int read_dir(RelayDir *d) {
    while (!d->rx_eof && d->rx_len < sizeof(d->rx) && memchr(d->rx, '\n', d->rx_len) == NULL) {
        ssize_t n = read(d->src_fd, d->rx + d->rx_len, sizeof(d->rx) - d->rx_len);
        if (n > 0) {
            d->rx_len += (size_t)n;
            continue;
        }
        if (n == 0) {
            d->rx_eof = 1;
            return 1;
        }
        if (errno == EINTR) continue;
        if (errno == EAGAIN || errno == EWOULDBLOCK) return 1;
        return 0;
    }
    return 1;
}

static int write_dir(RelayDir *d) {
    while (d->tx_off < d->tx_len) {
        ssize_t n = write(d->dst_fd, d->tx + d->tx_off, d->tx_len - d->tx_off);
        if (n > 0) {
            d->tx_off += (size_t)n;
            continue;
        }
        if (n == 0) return 0;
        if (errno == EINTR) continue;
        if (errno == EAGAIN || errno == EWOULDBLOCK) return 1;
        return 0;
    }
    d->tx_off = 0;
    d->tx_len = 0;
    return 1;
}

static int relay_mode(void) {
    int sock_fd = connect_daemon_socket();
    if (sock_fd < 0) return 1;

    int in_flags = fcntl(STDIN_FILENO, F_GETFL, 0);
    int out_flags = fcntl(STDOUT_FILENO, F_GETFL, 0);
    int set_in = 0;
    int set_out = 0;
    int rc = 1;

    static RelayDir up;
    static RelayDir down;
    memset(&up, 0, sizeof(up));
    memset(&down, 0, sizeof(down));
    up.src_fd = STDIN_FILENO;
    up.dst_fd = sock_fd;
    down.src_fd = sock_fd;
    down.dst_fd = STDOUT_FILENO;

    if (in_flags < 0 || out_flags < 0) goto cleanup;
    if (fcntl(STDIN_FILENO, F_SETFL, in_flags | O_NONBLOCK) < 0) goto cleanup;
    set_in = 1;
    if (fcntl(STDOUT_FILENO, F_SETFL, out_flags | O_NONBLOCK) < 0) goto cleanup;
    set_out = 1;

    for (;;) {
        if (!pump_dir(&up) || !pump_dir(&down)) goto cleanup;

        // On stdin EOF (once any complete frame already buffered is sent),
        // disconnect immediately so the daemon can revoke the session.
        if (up.rx_eof && up.rx_len == 0 && up.tx_off == up.tx_len) {
            rc = 0;
            goto cleanup;
        }
        // On socket EOF, exit cleanly once any complete buffered frame is flushed to stdout.
        if (down.rx_eof && down.rx_len == 0 && down.tx_off == down.tx_len) {
            rc = 0;
            goto cleanup;
        }

        short in_ev = 0;
        short out_ev = 0;
        short sock_ev = 0;

        if (!up.rx_eof && up.rx_len < sizeof(up.rx) && memchr(up.rx, '\n', up.rx_len) == NULL) {
            in_ev |= POLLIN;
        }
        if (up.tx_off < up.tx_len) {
            sock_ev |= POLLOUT;
        }
        if (!down.rx_eof && down.rx_len < sizeof(down.rx) && memchr(down.rx, '\n', down.rx_len) == NULL) {
            sock_ev |= POLLIN;
        }
        if (down.tx_off < down.tx_len) {
            out_ev |= POLLOUT;
        }

        struct pollfd fds[3];
        nfds_t nfds = 0;
        int idx_in = -1;
        int idx_out = -1;
        int idx_sock = -1;

        if (in_ev) {
            idx_in = (int)nfds;
            fds[nfds++] = (struct pollfd){ .fd = STDIN_FILENO, .events = in_ev, .revents = 0 };
        }
        if (out_ev) {
            idx_out = (int)nfds;
            fds[nfds++] = (struct pollfd){ .fd = STDOUT_FILENO, .events = out_ev, .revents = 0 };
        }
        if (sock_ev) {
            idx_sock = (int)nfds;
            fds[nfds++] = (struct pollfd){ .fd = sock_fd, .events = sock_ev, .revents = 0 };
        }
        if (nfds == 0) {
            rc = 0;
            goto cleanup;
        }

        int pr = poll(fds, nfds, -1);
        if (pr < 0) {
            if (errno == EINTR) continue;
            goto cleanup;
        }

        if (idx_in >= 0) {
            short re = fds[idx_in].revents;
            if (re & POLLNVAL) goto cleanup;
            if (re & (POLLIN | POLLHUP)) {
                if (!read_dir(&up)) goto cleanup;
            } else if (re & POLLERR) {
                goto cleanup;
            }
        }
        if (idx_sock >= 0) {
            short re = fds[idx_sock].revents;
            if (re & POLLNVAL) goto cleanup;
            if (re & (POLLIN | POLLHUP)) {
                if (!read_dir(&down)) goto cleanup;
            }
            if (re & POLLOUT) {
                if (!write_dir(&up)) goto cleanup;
            } else if ((re & POLLERR) && !(re & (POLLIN | POLLHUP))) {
                goto cleanup;
            }
        }
        if (idx_out >= 0) {
            short re = fds[idx_out].revents;
            if (re & (POLLNVAL | POLLERR | POLLHUP)) goto cleanup;
            if (re & POLLOUT) {
                if (!write_dir(&down)) goto cleanup;
            }
        }
    }

cleanup:
    memset_s(&up, sizeof(up), 0, sizeof(up));
    memset_s(&down, sizeof(down), 0, sizeof(down));
    if (set_in) (void)fcntl(STDIN_FILENO, F_SETFL, in_flags);
    if (set_out) (void)fcntl(STDOUT_FILENO, F_SETFL, out_flags);
    close(sock_fd);
    return rc;
}

int main(int argc, char **argv) {
    if (argc == 2 && strcmp(argv[1], "probe") == 0) return 0;
    signal(SIGPIPE, SIG_IGN);
    if (argc == 2 && strcmp(argv[1], "--peer") == 0) {
        alarm(PEER_TIMEOUT_SEC);
        return peer_mode();
    }
    if (argc == 1) {
        return relay_mode();
    }
    return 1;
}
