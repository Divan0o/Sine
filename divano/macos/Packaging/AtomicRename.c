// Mac-only, unprivileged atomic rename. Both directories must be opened by
// the parent. No path traversal, filesystem discovery or command execution.
#include <fcntl.h>
#include <stdio.h>
#include <string.h>
#include <sys/stat.h>
#include <unistd.h>

static int app(const char *name) {
    return !strcmp(name, "Sine.app") || !strcmp(name, "Divano Desk.app");
}

static int owned(int dir, const char *name, int bundle) {
    struct stat st;
    if (fstatat(dir, name, &st, AT_SYMLINK_NOFOLLOW) || st.st_uid != geteuid()) return 0;
    if (bundle) return S_ISDIR(st.st_mode);
    return S_ISREG(st.st_mode) && st.st_nlink == 1 && !(st.st_mode & 0111);
}

static int stage(const char *s) {
    // .memory-<action uuid>.tmp
    return strlen(s) == 48 && !strncmp(s, ".memory-", 8) &&
        strspn(s + 8, "abcdef0123456789-") == 36 && !strcmp(s + 44, ".tmp");
}

// fd 3 and 4 are pinned parents. fd 5 is the file checked by the daemon.
// Never accept an arbitrary destination or follow a replaced final component.
static int blob(const char *s) {
    return strlen(s)==69 && strspn(s,"0123456789abcdef")==64 && !strcmp(s+64,".blob");
}
static int same_entry(int fd, const char *name, const struct stat *file) {
    struct stat st;
    return !fstatat(fd,name,&st,AT_SYMLINK_NOFOLLOW) && S_ISREG(st.st_mode) &&
        st.st_dev==file->st_dev && st.st_ino==file->st_ino &&
        st.st_uid==geteuid() && !(st.st_mode&0111) && st.st_nlink==file->st_nlink;
}
static int transfer(const char *op, const char *src, const char *dst) {
    struct stat file, from, to;
    if (fstat(3,&from) || fstat(4,&to) || fstat(5,&file) ||
        !S_ISDIR(from.st_mode) || !S_ISDIR(to.st_mode) || from.st_dev!=to.st_dev ||
        from.st_uid!=geteuid() || to.st_uid!=geteuid() ||
        (from.st_mode&07777)!=0700 || (to.st_mode&07777)!=0700 ||
        !*src || !*dst || strchr(src,'/') || strchr(dst,'/') ||
        !same_entry(3,src,&file)) return 1;
    if (!strcmp(op,"retire-drop")) {
        if (!blob(src) || file.st_nlink!=1 || strcmp(src,dst) || from.st_ino!=to.st_ino) return 1;
        // A crash before unlink leaves a recognizable file for reconciliation.
        char staged[80];
        snprintf(staged,sizeof(staged),"%s.drop",src);
        if (renameatx_np(3,src,4,staged,RENAME_EXCL) ||
            !same_entry(4,staged,&file) || fsync(4) || unlinkat(4,staged,0)) return 1;
    } else if (!strcmp(op,"retire-detach")) {
        // Finish a legacy interrupted two-link transfer, keeping the verified peer.
        if ((!blob(src) && !blob(dst)) || file.st_nlink!=2 ||
            (from.st_ino==to.st_ino && !strcmp(src,dst)) ||
            !same_entry(4,dst,&file) || !same_entry(3,src,&file) || unlinkat(3,src,0)) return 1;
    } else {
        if (file.st_nlink!=1 || !(blob(src) || blob(dst)) ||
            (!blob(src) && *src=='.') || (!blob(dst) && *dst=='.')) return 1;
        if (renameatx_np(3,src,4,dst,RENAME_EXCL) || !same_entry(4,dst,&file)) return 1;
    }
    return fsync(3) || fsync(4);
}

int main(int argc, char **argv) {
    if (geteuid() != getuid()) return 1;
    if (argc == 2 && !strcmp(argv[1], "probe")) return 0;
    if (argc != 4) return 1;
    if (!strcmp(argv[1],"retire-move") || !strcmp(argv[1],"retire-drop") ||
        !strcmp(argv[1],"retire-detach")) return transfer(argv[1],argv[2],argv[3]);
    const int swap = !strcmp(argv[1], "exchange");
    if (!swap && strcmp(argv[1], "exclusive")) return 1;
    struct stat from, to;
    if (fstat(3, &from) || fstat(4, &to) ||
        !S_ISDIR(from.st_mode) || !S_ISDIR(to.st_mode) ||
        from.st_uid != geteuid() || to.st_uid != geteuid()) return 1;
    const int bundle = app(argv[2]) && app(argv[3]);
    if (!bundle) {
        if (from.st_dev != to.st_dev || from.st_ino != to.st_ino ||
            (from.st_mode & 07777) != 0700 || !stage(argv[2]) ||
            (strcmp(argv[3], "MEMORY.md") && strcmp(argv[3], "EXPERIENCE.md"))) return 1;
    }
    if (!owned(3, argv[2], bundle) || (swap && !owned(4, argv[3], bundle))) return 1;
    return renameatx_np(3, argv[2], 4, argv[3], swap ? RENAME_SWAP : RENAME_EXCL) == 0 ? 0 : 1;
}
