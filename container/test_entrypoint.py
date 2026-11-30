import io
import tarfile
import tempfile
import unittest
from pathlib import Path

from container.entrypoint import Spool, build_archive, extract_archive, included_path, safe_member


class SpoolTest(unittest.TestCase):
    def test_dedupes_and_acks(self) -> None:
        with tempfile.TemporaryDirectory() as directory:
            spool = Spool(Path(directory) / "events.jsonl")
            first = spool.append({"envelope": {"source": "a", "timestamp": 1}})
            second = spool.append({"envelope": {"source": "a", "timestamp": 1}})
            other = spool.append({"envelope": {"source": "b", "timestamp": 2}})
            self.assertEqual(first, second)
            self.assertEqual(len(spool.list()), 2)
            self.assertEqual(spool.ack({first}), 1)
            remaining = spool.list()
            self.assertEqual(len(remaining), 1)
            self.assertEqual(remaining[0]["id"], other)


class ArchiveTest(unittest.TestCase):
    def test_excludes_attachments_and_roundtrips(self) -> None:
        with tempfile.TemporaryDirectory() as directory:
            root = Path(directory) / "data"
            (root / "accounts").mkdir(parents=True)
            (root / "accounts" / "keys.json").write_text("ratchet", encoding="utf-8")
            (root / "attachments").mkdir()
            (root / "attachments" / "blob").write_bytes(b"nope")
            (root / "avatars" / "a").parent.mkdir()
            (root / "avatars" / "a").write_bytes(b"nope")
            (root / "spool").mkdir()
            (root / "spool" / "events.jsonl").write_text("{}\n", encoding="utf-8")
            blob = build_archive(root)
            names = tar_names(blob)
            self.assertIn("accounts/keys.json", names)
            self.assertIn("spool/events.jsonl", names)
            self.assertFalse(any("attachments" in name or "avatars" in name for name in names))

            restored = Path(directory) / "restored"
            extract_archive(blob, restored)
            self.assertEqual((restored / "accounts" / "keys.json").read_text(encoding="utf-8"), "ratchet")
            self.assertFalse((restored / "attachments").exists())

    def test_rejects_parent_segments(self) -> None:
        info = tarfile.TarInfo("../etc/passwd")
        info.type = tarfile.REGTYPE
        self.assertFalse(safe_member(info))
        self.assertFalse(included_path(Path("/tmp/elsewhere"), Path("/tmp/data")))


def tar_names(blob: bytes) -> set[str]:
    with tarfile.open(fileobj=io.BytesIO(blob), mode="r:gz") as archive:
        return set(archive.getnames())


if __name__ == "__main__":
    unittest.main()
