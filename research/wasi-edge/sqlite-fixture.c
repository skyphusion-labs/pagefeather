#include <stdint.h>
#include <stdio.h>
#include <string.h>

#include <php.h>
#include <Zend/zend_smart_str.h>
#include <ext/pdo/php_pdo_driver.h>
#include <sqlite3.h>
#ifdef PF_WASI_SEED_PAGE_DIGESTS
#include <openssl/sha.h>
#include "sqlite-seed-page-digests.h"
#endif

#define BLOCK_SIZE 4096
#define IMAGE_LIMIT (8 * 1024 * 1024)

static const char seed_path[] = "/pf-site/fixture.sqlite";
extern const pdo_driver_t pdo_sqlite_driver;

static sqlite3 *fixture_db(zval *connection)
{
    pdo_dbh_t *handle = Z_PDO_DBH_P(connection);
    if (!handle || handle->driver != &pdo_sqlite_driver || !handle->driver_data
        || handle->is_persistent || !handle->data_source || strcmp(handle->data_source, ":memory:") != 0) {
        return NULL;
    }
    // PHP 8.5 PDO SQLite puts this handle first in pdo_sqlite_db_handle.
    sqlite3 *db;
    memcpy(&db, handle->driver_data, sizeof(db));
    return db && sqlite3_get_autocommit(db) ? db : NULL;
}

static bool image_size_valid(sqlite3_int64 length)
{
    return length >= BLOCK_SIZE && length <= IMAGE_LIMIT && length % BLOCK_SIZE == 0;
}

static bool connect_image(sqlite3 *db, unsigned char *bytes, uint32_t length)
{
    if (memcmp(bytes, "SQLite format 3", sizeof("SQLite format 3")) != 0
        || bytes[16] != 16 || bytes[17] != 0 || bytes[18] != 1 || bytes[19] != 1) {
        sqlite3_free(bytes);
        return false;
    }

    // SQLite owns the buffer, including on error with FREEONCLOSE.
    return sqlite3_deserialize(db, "main", bytes, length, length,
                               SQLITE_DESERIALIZE_FREEONCLOSE | SQLITE_DESERIALIZE_RESIZEABLE) == SQLITE_OK;
}

PHP_FUNCTION(pf_wasi_load_sqlite_seed)
{
    zval *connection;
    ZEND_PARSE_PARAMETERS_START(1, 1)
        Z_PARAM_OBJECT_OF_CLASS(connection, php_pdo_get_dbh_ce())
    ZEND_PARSE_PARAMETERS_END();

    sqlite3 *db = fixture_db(connection);
    FILE *seed = db && !sqlite3_next_stmt(db, NULL) ? fopen(seed_path, "rb") : NULL;
    if (!seed) {
        RETURN_FALSE;
    }
    long length = fseek(seed, 0, SEEK_END) == 0 ? ftell(seed) : -1;
    if (!image_size_valid(length) || fseek(seed, 0, SEEK_SET) != 0) {
        fclose(seed);
        RETURN_FALSE;
    }

    unsigned char *bytes = sqlite3_malloc64((sqlite3_uint64) length);
    bool loaded = bytes && fread(bytes, 1, (size_t) length, seed) == (size_t) length;
    fclose(seed);
    if (!loaded) {
        sqlite3_free(bytes);
        RETURN_FALSE;
    }
    RETURN_BOOL(connect_image(db, bytes, (uint32_t) length));
}

// The Wasm target stores 32-bit lengths and block offsets in little-endian order.
PHP_FUNCTION(pf_wasi_export_sqlite_delta)
{
    zval *connection;
    ZEND_PARSE_PARAMETERS_START(1, 1)
        Z_PARAM_OBJECT_OF_CLASS(connection, php_pdo_get_dbh_ce())
    ZEND_PARSE_PARAMETERS_END();

    sqlite3 *db = fixture_db(connection);
    sqlite3_int64 length = 0;
    const unsigned char *image = db ? sqlite3_serialize(db, "main", &length, SQLITE_SERIALIZE_NOCOPY) : NULL;
    if (!image || !image_size_valid(length)) {
        RETURN_FALSE;
    }
#ifndef PF_WASI_SEED_PAGE_DIGESTS
    FILE *seed = fopen(seed_path, "rb");
    if (!seed) {
        RETURN_FALSE;
    }
#endif

    uint32_t size = (uint32_t) length;
    smart_str delta = {0};
    smart_str_appendl(&delta, (const char *) &size, sizeof(size));
    for (uint32_t offset = 0; offset < size; offset += BLOCK_SIZE) {
#ifdef PF_WASI_SEED_PAGE_DIGESTS
        size_t page = offset / BLOCK_SIZE;
        const unsigned char *baseline = page < sizeof(seed_page_digests) / sizeof(seed_page_digests[0])
            ? seed_page_digests[page] : empty_page_digest;
        unsigned char digest[SHA256_DIGEST_LENGTH];
        if (!SHA256(image + offset, BLOCK_SIZE, digest)) {
            smart_str_free(&delta);
            RETURN_FALSE;
        }
        bool changed = memcmp(baseline, digest, sizeof(digest)) != 0;
#else
        unsigned char block[BLOCK_SIZE];
        size_t read = fread(block, 1, sizeof(block), seed);
        if (ferror(seed)) {
            fclose(seed);
            smart_str_free(&delta);
            RETURN_FALSE;
        }
        memset(block + read, 0, sizeof(block) - read);
        bool changed = memcmp(block, image + offset, sizeof(block)) != 0;
#endif
        if (changed) {
            smart_str_appendl(&delta, (const char *) &offset, sizeof(offset));
            smart_str_appendl(&delta, (const char *) image + offset, BLOCK_SIZE);
        }
    }
#ifndef PF_WASI_SEED_PAGE_DIGESTS
    fclose(seed);
#endif
    RETURN_STR(smart_str_extract(&delta));
}

PHP_FUNCTION(pf_wasi_restore_sqlite_delta)
{
    zval *connection;
    zend_string *delta;
    ZEND_PARSE_PARAMETERS_START(2, 2)
        Z_PARAM_OBJECT_OF_CLASS(connection, php_pdo_get_dbh_ce())
        Z_PARAM_STR(delta)
    ZEND_PARSE_PARAMETERS_END();

    uint32_t size;
    const size_t entry_size = sizeof(uint32_t) + BLOCK_SIZE;
    if (ZSTR_LEN(delta) < sizeof(size) || (ZSTR_LEN(delta) - sizeof(size)) % entry_size != 0) {
        RETURN_FALSE;
    }
    memcpy(&size, ZSTR_VAL(delta), sizeof(size));
    sqlite3 *db = fixture_db(connection);
    FILE *seed = db && !sqlite3_next_stmt(db, NULL) && image_size_valid(size) ? fopen(seed_path, "rb") : NULL;
    if (!seed) {
        RETURN_FALSE;
    }
    unsigned char *bytes = sqlite3_malloc64(size);
    size_t read = bytes ? fread(bytes, 1, size, seed) : 0;
    bool loaded = bytes && !ferror(seed);
    fclose(seed);
    if (!loaded) {
        sqlite3_free(bytes);
        RETURN_FALSE;
    }
    memset(bytes + read, 0, size - read);

    uint32_t previous = 0;
    for (size_t i = sizeof(size); i < ZSTR_LEN(delta); i += entry_size) {
        uint32_t offset;
        const char *entry = ZSTR_VAL(delta) + i;
        memcpy(&offset, entry, sizeof(offset));
        if (offset % BLOCK_SIZE != 0 || offset >= size || (i > sizeof(size) && offset <= previous)) {
            sqlite3_free(bytes);
            RETURN_FALSE;
        }
        memcpy(bytes + offset, entry + sizeof(offset), BLOCK_SIZE);
        previous = offset;
    }
    RETURN_BOOL(connect_image(db, bytes, size));
}

ZEND_BEGIN_ARG_INFO_EX(sqlite_connection_args, 0, 0, 1)
    ZEND_ARG_OBJ_INFO(0, connection, PDO, 0)
ZEND_END_ARG_INFO()
ZEND_BEGIN_ARG_INFO_EX(sqlite_delta_args, 0, 0, 2)
    ZEND_ARG_OBJ_INFO(0, connection, PDO, 0)
    ZEND_ARG_TYPE_INFO(0, delta, IS_STRING, 0)
ZEND_END_ARG_INFO()

const zend_function_entry pf_wasi_sqlite_seed_functions[] = {
    PHP_FE(pf_wasi_load_sqlite_seed, sqlite_connection_args)
    PHP_FE_END
};

const zend_function_entry pf_wasi_sqlite_state_functions[] = {
    PHP_FE(pf_wasi_export_sqlite_delta, sqlite_connection_args)
    PHP_FE(pf_wasi_restore_sqlite_delta, sqlite_delta_args)
    PHP_FE_END
};
