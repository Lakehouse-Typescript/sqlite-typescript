/* Build-time declarations for the TypeScript host. Only the translated functions ship. */
#include "sqlite3.h"
#include <string.h>
#include <time.h>

extern int host_open(sqlite3_file*, const char*, int, int*);
extern int host_delete(sqlite3_vfs*, const char*, int);
extern int host_access(sqlite3_vfs*, const char*, int, int*);
extern int host_close(sqlite3_file*);
extern int host_read(sqlite3_file*, void*, int, sqlite3_int64);
extern int host_write(sqlite3_file*, const void*, int, sqlite3_int64);
extern int host_truncate(sqlite3_file*, sqlite3_int64);
extern int host_sync(sqlite3_file*, int);
extern int host_size(sqlite3_file*, sqlite3_int64*);
extern int host_lock(sqlite3_file*, int);
extern int host_unlock(sqlite3_file*, int);
extern int host_reserved(sqlite3_file*, int*);
extern int host_random(sqlite3_vfs*, int, char*);
extern int host_sleep(sqlite3_vfs*, int);
extern int host_time(sqlite3_vfs*, sqlite3_int64*);
extern int host_localtime(double, int*);
extern int host_progress(void*);
extern void host_scalar(sqlite3_context*, int, sqlite3_value**);
extern void host_step(sqlite3_context*, int, sqlite3_value**);
extern void host_final(sqlite3_context*);
extern void host_inverse(sqlite3_context*, int, sqlite3_value**);
extern void host_value(sqlite3_context*);
extern int host_collate(void*, int, const void*, int, const void*);
extern void host_destroy(void*);

extern int host_moved(sqlite3_file*, int*);
extern int host_map(sqlite3_file*, int, int, int, void volatile**);
extern int host_shmlock(sqlite3_file*, int, int, int);
extern int host_unmap(sqlite3_file*, int);
static void barrier(sqlite3_file* f) { /* Synchronous access, one JS execution context. */ }
static int fileControl(sqlite3_file* f, int op, void* arg) {
  if (op == SQLITE_FCNTL_HAS_MOVED) return host_moved(f, arg);
  return SQLITE_NOTFOUND;
}
static int sectorSize(sqlite3_file* f) { return 4096; }
static int characteristics(sqlite3_file* f) { return 0; }
static const sqlite3_io_methods methods = {
  2, host_close, host_read, host_write, host_truncate, host_sync, host_size,
  host_lock, host_unlock, host_reserved, fileControl, sectorSize, characteristics,
  host_map, host_shmlock, barrier, host_unmap
};
static int tsOpen(sqlite3_vfs* v, const char* name, sqlite3_file* f, int flags, int* out) {
  int rc = host_open(f, name, flags, out);
  f->pMethods = rc == SQLITE_OK ? &methods : 0;
  return rc;
}
static int tsFullPath(sqlite3_vfs* v, const char* name, int size, char* out) {
  size_t n = strlen(name);
  if (n >= size) return SQLITE_CANTOPEN;
  memcpy(out, name, n+1);
  return SQLITE_OK;
}

static sqlite3_vfs vfs = {
  2, sizeof(sqlite3_file), 1024, 0, "typescript", 0, tsOpen, host_delete, host_access, tsFullPath,
  0, 0, 0, 0, host_random, host_sleep, 0, 0, host_time
};
int sqlite3_os_init(void) { return sqlite3_vfs_register(&vfs, 1); }
int sqlite3_os_end(void) { return SQLITE_OK; }

struct tm* localtime_r(const time_t* pt, struct tm* out) {
  int parts[6];
  if (host_localtime((double)*pt, parts)) return 0;
  memset(out, 0, sizeof(*out));
  out->tm_year = parts[0] - 1900;
  out->tm_mon = parts[1];
  out->tm_mday = parts[2];
  out->tm_hour = parts[3];
  out->tm_min = parts[4];
  out->tm_sec = parts[5];
  return out;
}
void ts_progress(sqlite3* db, int interval) {
  sqlite3_progress_handler(db, interval, interval ? host_progress : 0, 0);
}
int ts_function(sqlite3* db, const char* name, int arity, int flags, void* key, int kind) {
  if (kind == 0) return sqlite3_create_function_v2(db, name, arity, flags, key, host_scalar, 0, 0, host_destroy);
  return sqlite3_create_window_function(db, name, arity, flags, key, host_step, host_final,
    kind == 2 ? host_value : 0, kind == 2 ? host_inverse : 0, host_destroy);
}
int ts_collation(sqlite3* db, const char* name, void* key) {
  return sqlite3_create_collation_v2(db, name, SQLITE_UTF8, key, host_collate, host_destroy);
}
extern int host_conflict(void*, int, sqlite3_changeset_iter*);
int ts_apply(sqlite3* db, int length, void* bytes) {
  return sqlite3changeset_apply(db, length, bytes, 0, host_conflict, 0);
}
extern int host_authorize(void*, int, const char*, const char*, const char*, const char*);
int ts_authorize(sqlite3* db) {
  return sqlite3_set_authorizer(db, host_authorize, 0);
}
