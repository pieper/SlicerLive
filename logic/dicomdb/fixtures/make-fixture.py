#!/usr/bin/env python3
"""Generate a synthetic ctkDICOMDatabase for the logic/dicomdb tests.

The SCHEMA is the real one, copied from CTK's dicom-schema.sql (version 0.8.1) so the reader is
tested against the table and column names it will meet in the field. The ROWS are synthetic - no
patient data belongs in a committed fixture, and a real database cannot be read in CI anyway.

    python3 logic/dicomdb/fixtures/make-fixture.py [outdir]

Writes, in the layout ctkDICOMDatabase itself uses:

    <outdir>/ctkDICOM.sql                                    the database
    <outdir>/ctkDICOMTagCache.sql                            the tag cache
    <outdir>/dicom/<study8>/<series8>/<instance32>.dcm        instances, hashed paths
    <outdir>/thumbs/<study8>/<series8>/<instance32>.png       thumbnails

`UseShortStoragePath` defaults to true in ctkDICOMDatabase, so the hashed layout is the normal case
and the one the fixture uses: the first 8 hex characters of the MD5 of the study and series UIDs,
and the full MD5 of the SOP instance UID.
"""
import hashlib
import os
import sqlite3
import sys

HERE = os.path.dirname(os.path.abspath(__file__))
OUT = sys.argv[1] if len(sys.argv) > 1 else os.path.join(HERE, "db")

# The subset of CTK's dicom-schema.sql the reader touches, verbatim in column order so a column
# index mix-up would show up. Kept inline rather than read from the CTK checkout, which is not
# present in CI.
SCHEMA = """
CREATE TABLE 'SchemaInfo' ( 'Version' VARCHAR(1024) NOT NULL );
INSERT INTO 'SchemaInfo' VALUES('0.8.1');

CREATE TABLE 'Images' (
  'SOPInstanceUID' VARCHAR(64) NOT NULL,
  'Filename' VARCHAR(1024) NULL,
  'URL' VARCHAR(2048) NULL,
  'SeriesInstanceUID' VARCHAR(64) NOT NULL ,
  'InsertTimestamp' VARCHAR(20) NOT NULL ,
  'DisplayedFieldsUpdatedTimestamp' DATETIME NULL ,
  PRIMARY KEY ('SOPInstanceUID')
);
CREATE TABLE 'Patients' (
  'UID' INTEGER PRIMARY KEY AUTOINCREMENT,
  'PatientsName' VARCHAR(255) NULL ,
  'PatientID' VARCHAR(255) NULL ,
  'PatientsBirthDate' DATE NULL ,
  'PatientsBirthTime' TIME NULL ,
  'PatientsSex' VARCHAR(1) NULL ,
  'PatientsAge' VARCHAR(10) NULL ,
  'PatientsComments' VARCHAR(255) NULL ,
  'InsertTimestamp' VARCHAR(20) NOT NULL ,
  'DisplayedPatientsName' VARCHAR(255) NULL ,
  'DisplayedNumberOfStudies' INT NULL ,
  'DisplayedLastStudyDate' DATE NULL ,
  'DisplayedFieldsUpdatedTimestamp' DATETIME NULL ,
  'Connections' VARCHAR(2048) NULL
);
CREATE TABLE 'Studies' (
  'StudyInstanceUID' VARCHAR(64) NOT NULL ,
  'PatientsUID' INT NOT NULL ,
  'StudyID' VARCHAR(255) NULL ,
  'StudyDate' DATE NULL ,
  'StudyTime' VARCHAR(20) NULL ,
  'StudyDescription' VARCHAR(255) NULL ,
  'AccessionNumber' VARCHAR(255) NULL ,
  'ModalitiesInStudy' VARCHAR(255) NULL ,
  'InstitutionName' VARCHAR(255) NULL ,
  'ReferringPhysician' VARCHAR(255) NULL ,
  'PerformingPhysiciansName' VARCHAR(255) NULL ,
  'InsertTimestamp' VARCHAR(20) NOT NULL ,
  'DisplayedNumberOfSeries' INT NULL ,
  'DisplayedFieldsUpdatedTimestamp' DATETIME NULL ,
  PRIMARY KEY ('StudyInstanceUID')
);
CREATE TABLE 'Series' (
  'SeriesInstanceUID' VARCHAR(64) NOT NULL ,
  'StudyInstanceUID' VARCHAR(64) NOT NULL ,
  'SeriesNumber' INT NULL ,
  'SeriesDate' DATE NULL ,
  'SeriesTime' VARCHAR(20) NULL ,
  'SeriesDescription' VARCHAR(255) NULL ,
  'Modality' VARCHAR(20) NULL ,
  'BodyPartExamined' VARCHAR(255) NULL ,
  'FrameOfReferenceUID' VARCHAR(64) NULL ,
  'AcquisitionNumber' INT NULL ,
  'ContrastAgent' VARCHAR(255) NULL ,
  'ScanningSequence' VARCHAR(45) NULL ,
  'EchoNumber' INT NULL ,
  'TemporalPosition' INT NULL ,
  'InsertTimestamp' VARCHAR(20) NOT NULL ,
  'DisplayedCount' INT NULL ,
  'DisplayedSize' VARCHAR(20) NULL ,
  'DisplayedNumberOfFrames' INT NULL ,
  'DisplayedFieldsUpdatedTimestamp' DATETIME NULL ,
  PRIMARY KEY ('SeriesInstanceUID')
);
CREATE TABLE 'Directories' ( 'Dirname' VARCHAR(1024) , PRIMARY KEY ('Dirname') );
CREATE TABLE 'ColumnDisplayProperties' (
  'TableName' VARCHAR(64) NOT NULL,
  'FieldName' VARCHAR(64) NOT NULL ,
  'DisplayedName' VARCHAR(255) NULL ,
  'Visibility' INT NULL DEFAULT 1 ,
  'Weight' INT NULL ,
  'Format' VARCHAR(255) NULL ,
  PRIMARY KEY ('TableName', 'FieldName')
);
CREATE INDEX IF NOT EXISTS 'ImagesSeriesIndex' ON 'Images' ('SeriesInstanceUID');
CREATE INDEX IF NOT EXISTS 'SeriesStudyIndex' ON 'Series' ('StudyInstanceUID');
CREATE INDEX IF NOT EXISTS 'StudiesPatientIndex' ON 'Studies' ('PatientsUID');
"""

# A handful of the real ColumnDisplayProperties rows, including the Format JSON, so the reader's
# handling of resizeMode/sort is exercised against the real shape.
DISPLAY_PROPERTIES = [
    ("Patients", "DisplayedPatientsName", "Patient name", 1, 1, '{"resizeMode":"stretch"}'),
    ("Patients", "PatientID", "Patient ID", 1, 2, ""),
    ("Patients", "PatientsBirthDate", "Birth date", 1, 3, '{"resizeMode":"resizeToContents"}'),
    ("Patients", "PatientsName", "Patient name", 0, 0, ""),
    ("Patients", "InsertTimestamp", "Date added", 1, 7, '{"sort": "descending"}'),
    ("Studies", "StudyDate", "Study date", 1, 1, '{"resizeMode":"resizeToContents", "sort": "ascending"}'),
    ("Studies", "StudyDescription", "Study description", 1, 3, '{"resizeMode":"stretch"}'),
    ("Studies", "DisplayedNumberOfSeries", "Series", 1, 4, '{"resizeMode":"resizeToContents"}'),
    ("Studies", "StudyInstanceUID", "", 0, 0, ""),
    ("Series", "SeriesNumber", "Series #", 1, 1, '{"resizeMode":"resizeToContents", "sort": "ascending"}'),
    ("Series", "SeriesDescription", "Series description", 1, 2, '{"resizeMode":"stretch"}'),
    ("Series", "Modality", "Modality", 1, 3, '{"resizeMode":"resizeToContents"}'),
    ("Series", "DisplayedCount", "Count", 1, 5, '{"resizeMode":"resizeToContents"}'),
    ("Series", "SeriesInstanceUID", "", 0, 0, ""),
]

ROOT = "1.2.826.0.1.3680043.8.498.11111"


def short(uid):
    return hashlib.md5(uid.encode()).hexdigest()[:8]


def full(uid):
    return hashlib.md5(uid.encode()).hexdigest()


def main():
    os.makedirs(OUT, exist_ok=True)
    db_path = os.path.join(OUT, "ctkDICOM.sql")
    if os.path.exists(db_path):
        os.remove(db_path)
    db = sqlite3.connect(db_path)
    db.executescript(SCHEMA)
    db.executemany(
        "INSERT INTO ColumnDisplayProperties VALUES (?,?,?,?,?,?)", DISPLAY_PROPERTIES
    )

    # Two patients. The second has a comma and a caret in the name, and a NULL birth date, because
    # both are ordinary in real databases and both have broken readers before.
    patients = [
        # PatientsName, PatientID, birth, sex, DisplayedPatientsName, studies
        ("PHANTOM^CT^^^", "CT-001", "19700101", "M", "Phantom, CT", 2),
        ("O'Brien^Máire^^Dr.^", "MR-002", None, "F", "O'Brien, Máire (Dr.)", 1),
    ]
    tag_rows = []
    studies_spec = [
        # patient index, study suffix, date, description, series
        (0, "1", "20231101", "CT CHEST", [("1", "CT", "Axial CT", 5), ("2", "SEG", "Segmentation", 1)]),
        (0, "2", "20231115", "CT FOLLOW UP", [("1", "CT", "Axial CT", 3)]),
        (1, "3", "20230910", "MR BRAIN", [("1", "MR", "T1 SAG", 4)]),
    ]

    for index, (name, pid, birth, sex, displayed, n_studies) in enumerate(patients):
        db.execute(
            "INSERT INTO Patients (PatientsName, PatientID, PatientsBirthDate, PatientsSex,"
            " InsertTimestamp, DisplayedPatientsName, DisplayedNumberOfStudies, DisplayedLastStudyDate)"
            " VALUES (?,?,?,?,?,?,?,?)",
            (name, pid, birth, sex, "2023-11-20 10:0%d:00" % index, displayed, n_studies,
             "20231115" if index == 0 else "20230910"),
        )

    for patient_index, suffix, date, description, series in studies_spec:
        study_uid = "%s.%s" % (ROOT, suffix)
        db.execute(
            "INSERT INTO Studies (StudyInstanceUID, PatientsUID, StudyID, StudyDate, StudyTime,"
            " StudyDescription, AccessionNumber, ModalitiesInStudy, InstitutionName, InsertTimestamp,"
            " DisplayedNumberOfSeries) VALUES (?,?,?,?,?,?,?,?,?,?,?)",
            (study_uid, patient_index + 1, "S%s" % suffix, date, "120000", description,
             "ACC%s" % suffix, "\\".join(sorted({m for _, m, _, _ in series})),
             "Test Hospital", "2023-11-20 10:00:00", len(series)),
        )
        for series_number, modality, series_description, n_instances in series:
            series_uid = "%s.%s" % (study_uid, series_number)
            db.execute(
                "INSERT INTO Series (SeriesInstanceUID, StudyInstanceUID, SeriesNumber, SeriesDate,"
                " SeriesTime, SeriesDescription, Modality, BodyPartExamined, FrameOfReferenceUID,"
                " InsertTimestamp, DisplayedCount, DisplayedSize, DisplayedNumberOfFrames)"
                " VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?)",
                (series_uid, study_uid, int(series_number), date, "120000", series_description,
                 modality, "CHEST" if modality == "CT" else "HEAD", "%s.for" % study_uid,
                 "2023-11-20 10:00:00", n_instances, "512x512", 1),
            )
            for instance_index in range(n_instances):
                instance_uid = "%s.%d" % (series_uid, instance_index + 1)
                relative = "dicom/%s/%s/%s.dcm" % (
                    short(study_uid), short(series_uid), full(instance_uid))
                db.execute(
                    "INSERT INTO Images (SOPInstanceUID, Filename, URL, SeriesInstanceUID,"
                    " InsertTimestamp) VALUES (?,?,?,?,?)",
                    (instance_uid, relative, None, series_uid, "2023-11-20 10:00:00"),
                )
                # the file itself, and a thumbnail, so path resolution can be tested end to end
                path = os.path.join(OUT, relative)
                os.makedirs(os.path.dirname(path), exist_ok=True)
                with open(path, "wb") as handle:
                    handle.write(b"\0" * 128 + b"DICM" + instance_uid.encode())
                thumb = os.path.join(OUT, "thumbs", short(study_uid), short(series_uid),
                                     "%s.png" % full(instance_uid))
                os.makedirs(os.path.dirname(thumb), exist_ok=True)
                with open(thumb, "wb") as handle:
                    handle.write(b"\x89PNG\r\n\x1a\n")
                tag_rows.append((instance_uid, "0008,0060", modality))
                tag_rows.append((instance_uid, "0020,0013", str(instance_index + 1)))

    # One instance stored by ABSOLUTE path, outside the database directory. Real databases contain
    # these when files were indexed in place rather than copied, and they are unreachable through a
    # single granted directory handle - the reader has to say so rather than fail.
    outside_uid = "%s.3.1.99" % ROOT
    db.execute(
        "INSERT INTO Images (SOPInstanceUID, Filename, URL, SeriesInstanceUID, InsertTimestamp)"
        " VALUES (?,?,?,?,?)",
        (outside_uid, "/elsewhere/on/disk/indexed-in-place.dcm", None,
         "%s.3.1" % ROOT, "2023-11-20 10:00:00"),
    )
    # And one reachable only by URL, which needs its own retrieval path.
    db.execute(
        "INSERT INTO Images (SOPInstanceUID, Filename, URL, SeriesInstanceUID, InsertTimestamp)"
        " VALUES (?,?,?,?,?)",
        ("%s.3.1.98" % ROOT, None, "https://example.invalid/wado/instance",
         "%s.3.1" % ROOT, "2023-11-20 10:00:00"),
    )
    db.execute("INSERT INTO Directories VALUES ('dicom')")
    db.commit()
    db.close()

    cache_path = os.path.join(OUT, "ctkDICOMTagCache.sql")
    if os.path.exists(cache_path):
        os.remove(cache_path)
    cache = sqlite3.connect(cache_path)
    cache.execute(
        "CREATE TABLE TagCache (SOPInstanceUID, Tag, Value, PRIMARY KEY (SOPInstanceUID, Tag))"
    )
    # ctkDICOMDatabase upper-cases tags before caching them; the reader must match that.
    cache.executemany(
        "INSERT OR REPLACE INTO TagCache VALUES (?,?,?)",
        [(uid, tag.upper(), value) for uid, tag, value in tag_rows],
    )
    cache.commit()
    cache.close()

    print("wrote %s (%d bytes)" % (db_path, os.path.getsize(db_path)))
    print("wrote %s (%d bytes)" % (cache_path, os.path.getsize(cache_path)))




def make_stress():
    """A second fixture for the file-format edges a ctkDICOM.sql may not happen to contain.

    Each of these silently corrupts data if the reader gets it wrong, so they are worth a fixture of
    their own rather than hoping the realistic one covers them:

      * records larger than a page, which spill onto overflow pages (format 1.6)
      * enough rows to force an interior b-tree page rather than a single leaf (2.3)
      * every serial type: NULL, 1/2/3/4/6/8 byte integers, float, the constants 0 and 1, blob, text
      * integers beyond 2^53, which cannot survive as a JavaScript number
    """
    path = os.path.join(OUT, "stress.sql")
    if os.path.exists(path):
        os.remove(path)
    db = sqlite3.connect(path)
    db.execute("CREATE TABLE wide (id INTEGER PRIMARY KEY, label TEXT, payload TEXT, data BLOB)")
    # 40 KB of text per row, an order of magnitude past the 4 KB page size. Four rows is enough to
    # exercise the overflow chain; more only inflates a committed fixture.
    for i in range(4):
        db.execute(
            "INSERT INTO wide (label, payload, data) VALUES (?,?,?)",
            ("row-%d" % i, ("overflow-%04d-" % i) * 3000, bytes([i]) * 9000),
        )
    # Enough small rows to need an interior page. At a 4 KB page and ~20 bytes a row a leaf holds
    # roughly 180, so 600 guarantees a second level without making the fixture large.
    db.execute("CREATE TABLE many (id INTEGER PRIMARY KEY, n INTEGER, s TEXT)")
    db.executemany(
        "INSERT INTO many (n, s) VALUES (?,?)",
        [(i, "s%05d" % i) for i in range(600)],
    )
    # every serial type in one row, plus the integer widths SQLite picks per magnitude
    db.execute(
        # `nothing` cannot be a column name: NOTHING is a keyword as of SQLite 3.51
        # (ON CONFLICT DO NOTHING), so the NULL column is called `nul`.
        "CREATE TABLE types (id INTEGER PRIMARY KEY, nul, i1, i2, i3, i4, i6, i8, f, zero, one,"
        " blob BLOB, text TEXT, negative, big)"
    )
    db.execute(
        "INSERT INTO types (nul, i1, i2, i3, i4, i6, i8, f, zero, one, blob, text, negative, big)"
        " VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?)",
        (None, 7, 300, 100000, 1000000000, 100000000000, 4000000000000000000,
         -2.5, 0, 1, b"\x00\x01\xfe\xff", "café 中文", -12345,
         9007199254740993),  # 2^53 + 1: not representable as a JS number
    )
    db.commit()
    db.close()
    print("wrote %s (%d bytes)" % (path, os.path.getsize(path)))


if __name__ == "__main__":
    main()
    make_stress()
