CREATE TABLE buckets (
    name TEXT PRIMARY KEY,
    created_at INTEGER NOT NULL
);

CREATE TABLE blobs (
    id TEXT PRIMARY KEY,
    drive_file_id TEXT NOT NULL UNIQUE,
    size INTEGER NOT NULL,
    md5 TEXT NOT NULL,
    sha256 TEXT NOT NULL,
    created_at INTEGER NOT NULL,
    gc_after INTEGER
);

CREATE INDEX idx_blobs_gc
    ON blobs (gc_after)
    WHERE gc_after IS NOT NULL;

CREATE TABLE objects (
    bucket TEXT NOT NULL REFERENCES buckets(name),
    key TEXT NOT NULL,
    version_id TEXT NOT NULL UNIQUE,
    size INTEGER NOT NULL,
    etag TEXT NOT NULL,
    content_type TEXT NOT NULL DEFAULT 'application/octet-stream',
    content_encoding TEXT,
    content_disposition TEXT,
    cache_control TEXT,
    user_metadata TEXT NOT NULL DEFAULT '{}',
    is_multipart INTEGER NOT NULL DEFAULT 0,
    part_count INTEGER NOT NULL DEFAULT 1,
    created_at INTEGER NOT NULL,
    PRIMARY KEY (bucket, key)
);

CREATE TABLE object_parts (
    version_id TEXT NOT NULL,
    part_number INTEGER NOT NULL,
    blob_id TEXT NOT NULL REFERENCES blobs(id),
    byte_offset INTEGER NOT NULL,
    byte_length INTEGER NOT NULL,
    PRIMARY KEY (version_id, part_number)
);

CREATE INDEX idx_object_parts_blob
    ON object_parts (blob_id);

CREATE INDEX idx_object_parts_offset
    ON object_parts (version_id, byte_offset);

CREATE TABLE multipart_uploads (
    upload_id TEXT PRIMARY KEY,
    bucket TEXT NOT NULL REFERENCES buckets(name),
    key TEXT NOT NULL,
    content_type TEXT NOT NULL DEFAULT 'application/octet-stream',
    content_encoding TEXT,
    content_disposition TEXT,
    cache_control TEXT,
    user_metadata TEXT NOT NULL DEFAULT '{}',
    state TEXT NOT NULL DEFAULT 'open'
        CHECK (state IN ('open', 'completing', 'aborted')),
    completing_at INTEGER,
    created_at INTEGER NOT NULL,
    expires_at INTEGER NOT NULL
);

CREATE INDEX idx_multipart_bucket_key
    ON multipart_uploads (bucket, key);

CREATE INDEX idx_multipart_expires
    ON multipart_uploads (expires_at);

CREATE TABLE multipart_parts (
    upload_id TEXT NOT NULL REFERENCES multipart_uploads(upload_id) ON DELETE CASCADE,
    part_number INTEGER NOT NULL,
    blob_id TEXT NOT NULL REFERENCES blobs(id),
    size INTEGER NOT NULL,
    etag TEXT NOT NULL,
    uploaded_at INTEGER NOT NULL,
    PRIMARY KEY (upload_id, part_number)
);

CREATE INDEX idx_multipart_parts_blob
    ON multipart_parts (blob_id);

CREATE TABLE system_meta (
    key TEXT PRIMARY KEY,
    value TEXT NOT NULL,
    updated_at INTEGER NOT NULL
);
