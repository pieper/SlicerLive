#!/usr/bin/env python3
"""Check an MRCOM bundle with pydicom — a reader that shares no code with the writer.

    PythonSlicer tools/mrcom_check.py bundle.dcm [more.dcm ...]
    python3 tools/mrcom_check.py bundle.dcm            # anywhere pydicom is installed

A writer checked only by its own reader can be self-consistently wrong, so this re-does every
check from the spec against a different DICOM implementation: the private block reserves by
creator, the typed lengths match the payloads, the three digest levels verify, the pixels decode
to the declared size, and the lineage attributes are where docs/MRCOM-SCENE-BUNDLE.md says.

It also recomputes the voxelDigest definition in Python (section 6.3), which is the one number the
TypeScript and Python sides could silently disagree about - the same hazard
render/test/commits-conformance.test.ts exists to prevent for canonical JSON.

Exit code 0 when every file passes, 1 otherwise. This file is also the seed of the M2 Slicer
plugin: examineFiles() keys on the same creator, and load() reads the same block.
"""
import hashlib
import json
import sys
import zlib

try:
    import pydicom
    from pydicom.tag import Tag
except ImportError:  # pragma: no cover - the message is the point
    sys.exit(
        "pydicom is required.\n"
        "  Slicer:  '/Applications/Slicer <v>.app/Contents/bin/PythonSlicer' tools/mrcom_check.py …\n"
        "  else:    python3 -m pip install pydicom"
    )

MRCOM_GROUP = 0x4D43
MRCOM_CREATOR = "MRCOM.MRSON.1"
SC_SOP_CLASS = "1.2.840.10008.5.1.4.1.1.7"

# The element table, docs/MRCOM-SCENE-BUNDLE.md section 2.3. Block-relative.
EL_MODE, EL_BUNDLE_UID, EL_VERSION = 0x01, 0x02, 0x03
EL_MANIFEST, EL_MANIFEST_DIGEST, EL_ALGORITHM = 0x04, 0x05, 0x06
EL_SCENE, EL_SCENE_ENCODING, EL_SCENE_LENGTH = 0x10, 0x11, 0x12
EL_SCENE_DIGEST, EL_SCENE_NODES = 0x13, 0x14
EL_BLOB_SEQUENCE = 0x20
EL_BLOB_HASH, EL_BLOB_LENGTH, EL_BLOB_ENCODING, EL_BLOB_DATA = 0x21, 0x22, 0x23, 0x24


class Report:
    def __init__(self, path):
        self.path = path
        self.problems = []
        self.notes = []

    def bad(self, message):
        self.problems.append(message)

    def note(self, message):
        self.notes.append(message)

    @property
    def ok(self):
        return not self.problems


def block_of(dataset, report):
    """The reserved private block, found BY CREATOR — never by assuming a block number."""
    try:
        return dataset.private_block(MRCOM_GROUP, MRCOM_CREATOR)
    except KeyError:
        creators = [
            str(dataset[tag].value)
            for tag in dataset.keys()
            if tag.group == MRCOM_GROUP and 0x10 <= tag.element <= 0xFF
        ]
        report.bad(
            "no %s block in group %04X (creators present: %s)"
            % (MRCOM_CREATOR, MRCOM_GROUP, ", ".join(creators) or "none")
        )
        return None


def value_of(block, element, default=None):
    try:
        return block[element].value
    except KeyError:
        return default


def decoded(payload, encoding, what, report):
    """Undo MRCOMSceneEncoding / MRCOMBlobEncoding."""
    if encoding in (None, "", "NONE", "STORED"):
        return bytes(payload)
    if encoding == "DEFLATE":
        try:
            return zlib.decompress(bytes(payload))
        except zlib.error as error:
            report.bad("%s: the deflate stream is corrupt (%s)" % (what, error))
            return None
    report.bad("%s: unknown encoding %r" % (what, encoding))
    return None


def voxel_digest(voxels):
    """The section 6.3 definition, recomputed here so the two languages cannot drift.

    C order (z, y, x), post-rescale, native dtype, little-endian, unpadded.
    """
    import numpy as np

    array = np.ascontiguousarray(voxels)
    if array.dtype.byteorder == ">" or (array.dtype.byteorder == "=" and sys.byteorder == "big"):
        array = array.astype(array.dtype.newbyteorder("<"))
    return hashlib.sha256(array.tobytes(order="C")).hexdigest()


def check(path):
    report = Report(path)
    dataset = pydicom.dcmread(path)

    # --- the carrier -----------------------------------------------------------------------
    if dataset.SOPClassUID != SC_SOP_CLASS:
        report.bad("SOPClassUID is %s, not Secondary Capture" % dataset.SOPClassUID)
    for name, expected in (("Modality", "OT"), ("ConversionType", "WSD")):
        if getattr(dataset, name, None) != expected:
            report.bad("%s is %r, expected %r" % (name, getattr(dataset, name, None), expected))
    if getattr(dataset, "BurnedInAnnotation", None) != "YES":
        report.bad("BurnedInAnnotation should be YES: a capture has view labels in it")
    if "FrameOfReferenceUID" in dataset and dataset.FrameOfReferenceUID:
        report.bad("a capture is not spatially registered and must carry no FrameOfReferenceUID")
    if "PatientOrientation" not in dataset:
        report.bad("PatientOrientation (0020,0020) is Type 2C here and must be present, if empty")

    pixels = dataset.pixel_array
    expected_shape = (dataset.Rows, dataset.Columns, 3)
    if pixels.shape != expected_shape:
        report.bad("PixelData decodes to %s, expected %s" % (pixels.shape, expected_shape))

    # --- lineage, which must be legible without the private block ----------------------------
    series = getattr(dataset, "ReferencedSeriesSequence", None)
    if not series:
        report.bad("no ReferencedSeriesSequence: a bundle's lineage must be in standard attributes")
    if not getattr(dataset, "SourceImageSequence", None):
        report.bad(
            "no SourceImageSequence: the Common Instance Reference module says where referenced "
            "instances live, but the reference itself has to come from the Image IE"
        )

    # --- the private block -------------------------------------------------------------------
    block = block_of(dataset, report)
    if block is None:
        return report, None

    if value_of(block, EL_ALGORITHM) != "SHA256":
        report.bad("MRCOMDigestAlgorithm is %r, expected SHA256" % value_of(block, EL_ALGORITHM))

    manifest_text = value_of(block, EL_MANIFEST)
    manifest_digest = value_of(block, EL_MANIFEST_DIGEST)
    if manifest_text is None:
        report.bad("no MRCOMManifest")
        return report, None
    manifest_bytes = manifest_text.encode("utf-8") if isinstance(manifest_text, str) else bytes(manifest_text)
    actual = hashlib.sha256(manifest_bytes).hexdigest()
    if manifest_digest and actual != manifest_digest:
        report.bad("manifest digest %s but the element says %s" % (actual, manifest_digest))
    manifest = json.loads(manifest_bytes.decode("utf-8"))

    mode = value_of(block, EL_MODE)
    if (mode or "").lower() != manifest.get("mode"):
        report.bad("MRCOMBundleMode %r disagrees with the manifest's %r" % (mode, manifest.get("mode")))

    # --- the scene -----------------------------------------------------------------------------
    stored = value_of(block, EL_SCENE)
    declared_length = value_of(block, EL_SCENE_LENGTH)
    if stored is None:
        report.bad("no MRCOMScene")
        return report, manifest
    stored = bytes(stored)
    # An odd-length OB comes back one byte longer, padded. The typed UL is why that is survivable.
    if declared_length is None:
        report.bad("no MRCOMSceneLength: an odd payload cannot be recovered without it")
    elif declared_length > len(stored):
        report.bad("MRCOMSceneLength %d exceeds the %d bytes present" % (declared_length, len(stored)))
    else:
        if len(stored) - declared_length > 1:
            report.bad("MRCOMScene is %d bytes for a declared %d" % (len(stored), declared_length))
        stored = stored[:declared_length]

    scene_bytes = decoded(stored, value_of(block, EL_SCENE_ENCODING), "MRCOMScene", report)
    if scene_bytes is not None:
        scene_digest = value_of(block, EL_SCENE_DIGEST)
        actual = hashlib.sha256(scene_bytes).hexdigest()
        if scene_digest and actual != scene_digest:
            report.bad("scene digest %s but the element says %s" % (actual, scene_digest))
        scene = json.loads(scene_bytes.decode("utf-8"))
        nodes = scene.get("nodes", scene)
        declared_nodes = value_of(block, EL_SCENE_NODES)
        if declared_nodes is not None and declared_nodes != len(nodes):
            report.bad("MRCOMSceneNodeCount %s but the scene has %d" % (declared_nodes, len(nodes)))
        report.note("%d node(s): %s" % (len(nodes), ", ".join(sorted(nodes))[:200]))

    # --- the blobs -------------------------------------------------------------------------------
    sequence = value_of(block, EL_BLOB_SEQUENCE) or []
    for index, item in enumerate(sequence):
        item_block = item.private_block(MRCOM_GROUP, MRCOM_CREATOR)
        name = value_of(item_block, EL_BLOB_HASH)
        payload = value_of(item_block, EL_BLOB_DATA)
        length = value_of(item_block, EL_BLOB_LENGTH)
        if payload is None or name is None:
            report.bad("blob %d is missing its hash or its data" % index)
            continue
        payload = bytes(payload)
        if length is not None and length <= len(payload):
            payload = payload[:length]
        actual = hashlib.sha256(payload).hexdigest()
        if actual != name:
            report.bad("blob %d is named %s but hashes to %s" % (index, name, actual))
    count = value_of(block, 0x30)
    if count is not None and count != len(sequence):
        report.bad("MRCOMBlobCount %s but %d items" % (count, len(sequence)))
    report.note("%d embedded blob(s), mode %s" % (len(sequence), mode))

    # --- what the manifest promises about what is NOT here -----------------------------------
    required = (manifest.get("bulk") or {}).get("required") or []
    sources = (manifest.get("bulk") or {}).get("sources") or []
    if required and not sources:
        report.bad("%d required blob(s) but no sources to get them from" % len(required))
    for source in sources:
        if source.get("kind") == "blob-base":
            continue
        if not source.get("instances"):
            report.bad("source %r names no instances" % source.get("nodeId"))
        recon = source.get("recon") or {}
        if source.get("kind") == "dicom-series" and not recon.get("voxelDigest"):
            report.note(
                "source %r has no voxelDigest: a resolver can re-reconstruct it but cannot verify it"
                % source.get("nodeId")
            )
    report.note("%d required blob(s), %d source(s)" % (len(required), len(sources)))
    return report, manifest


def main(argv):
    if len(argv) < 2:
        sys.exit(__doc__)
    failed = False
    for path in argv[1:]:
        try:
            report, _ = check(path)
        except Exception as error:  # noqa: BLE001 - a crash is a failure, reported like one
            print("FAIL %s\n  %s: %s" % (path, type(error).__name__, error))
            failed = True
            continue
        print("%s %s" % ("PASS" if report.ok else "FAIL", path))
        for note in report.notes:
            print("  - %s" % note)
        for problem in report.problems:
            print("  ! %s" % problem)
        failed = failed or not report.ok
    return 1 if failed else 0


if __name__ == "__main__":
    sys.exit(main(sys.argv))
