"""Reconcile private uploads, even if the API or analysis dispatcher is paused."""
import json
from pathlib import Path
import os
import re
import time
import zipfile


UUID = r"[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}"
PENDING = "UPLOAD#PENDING"
# The part grant lasts 5 minutes. Conversion can queue for 60 minutes and
# run for 15. Start the clock when the sweeper first observes a closed row.
RECHECK = (5 * 60, 20 * 60, 90 * 60)


def key(pk, sk="META"):
    return {"pk": {"S": pk}, "sk": {"S": sk}}


def n(value):
    return {"N": str(value)}


def number(row, name):
    value = int(row[name]["N"])
    if value < 0:
        raise ValueError("Invalid upload counter")
    return value


def code(error):
    return getattr(error, "response", {}).get("Error", {}).get("Code")


class Sweep:
    def __init__(self, db, s3, table, bucket, now):
        if not re.fullmatch(r"resonant-uploads-[a-z0-9-]+", bucket):
            raise ValueError("Expected a dedicated upload bucket")
        self.db, self.s3, self.table, self.bucket, self.now = db, s3, table, bucket, now

    def pending(self):
        args = dict(TableName=self.table, ConsistentRead=True, KeyConditionExpression="pk = :pk",
                    ExpressionAttributeValues={":pk": {"S": PENDING}})
        while True:
            page = self.db.query(**args)
            yield from page.get("Items", [])
            if not page.get("LastEvaluatedKey"):
                return
            args["ExclusiveStartKey"] = page["LastEvaluatedKey"]

    def read(self, pk):
        return self.db.get_item(TableName=self.table, Key=key(pk), ConsistentRead=True).get("Item")

    def expire(self, owner, upload, closed_pk):
        draft_pk = "UPLOAD#" + owner
        draft = self.read(draft_pk)
        if (not draft or draft.get("owner", {}).get("S") != owner or
                draft.get("id", {}).get("S") != upload or
                draft.get("state", {}).get("S") not in ("draft", "uploading") or
                number(draft, "expires") > self.now):
            return
        amount = number(draft, "reservedMicros")
        writes = [{"Update": {
            "TableName": self.table, "Key": key(draft_pk),
            "ConditionExpression": ("#owner = :owner AND #id = :id AND revision = :revision "
                                    "AND #state IN (:draft, :uploading) AND #expires <= :now "
                                    "AND reservedMicros = :reserved"),
            "UpdateExpression": "SET #state = :closed, reservedMicros = :zero ADD revision :one",
            "ExpressionAttributeNames": {"#owner": "owner", "#state": "state", "#id": "id", "#expires": "expires"},
            "ExpressionAttributeValues": {
                ":owner": {"S": owner}, ":id": {"S": upload}, ":revision": n(number(draft, "revision")),
                ":draft": {"S": "draft"}, ":uploading": {"S": "uploading"}, ":now": n(self.now),
                ":reserved": n(amount), ":closed": {"S": "cancelled"}, ":zero": n(0), ":one": n(1)}
        }}, {"Put": {
            "TableName": self.table, "ConditionExpression": "attribute_not_exists(pk)",
            "Item": {**key(closed_pk), "state": {"S": "cancelled"}, "closedAt": n(self.now)}
        }}]
        if amount:
            writes.append({"Update": {
                "TableName": self.table, "Key": key("UPLOAD#CONTROL"),
                "ConditionExpression": "heldMicros >= :amount", "UpdateExpression": "ADD heldMicros :minus",
                "ExpressionAttributeValues": {":amount": n(amount), ":minus": n(-amount)}
            }})
        try:
            self.db.transact_write_items(TransactItems=writes)
        except Exception as error:
            # Accept or cancel may already have won. Always reread the closure.
            if code(error) != "TransactionCanceledException":
                raise

    def clean(self, prefix, keep):
        for page in self.s3.get_paginator("list_multipart_uploads").paginate(Bucket=self.bucket, Prefix=prefix):
            for part in page.get("Uploads", []):
                if not part["Key"].startswith(prefix):
                    raise ValueError("Unexpected transfer path")
                try:
                    self.s3.abort_multipart_upload(Bucket=self.bucket, Key=part["Key"], UploadId=part["UploadId"])
                except Exception as error:
                    if code(error) != "NoSuchUpload":
                        raise

        prep_keys = set()
        for page in self.s3.get_paginator("list_object_versions").paginate(Bucket=self.bucket, Prefix=prefix):
            discard = []
            for entry in page.get("Versions", []) + page.get("DeleteMarkers", []):
                name, version = entry["Key"], entry["VersionId"]
                if not name.startswith(prefix) or not version or version == "null":
                    raise ValueError("Unexpected unversioned upload")
                if (name, version) not in keep:
                    discard.append({"Key": name, "VersionId": version})
                if prefix.startswith("staging/"):
                    digest = name[len(prefix):].split("/", 1)[0]
                    if re.fullmatch(r"[a-f0-9]{64}", digest):
                        prep_keys.add(digest)
            if discard:
                result = self.s3.delete_objects(Bucket=self.bucket, Delete={"Objects": discard, "Quiet": True})
                if result.get("Errors"):
                    raise RuntimeError("One or more discarded object versions could not be removed")
        return prep_keys

    def scrub(self, owner, upload, prep_keys):
        # PREP rows have a TTL as a fallback. Removing them also fences a late
        # converter's conditional write. No edits to the accepted library.
        for digest in prep_keys:
            self.db.delete_item(TableName=self.table, Key=key(f"PREP#{owner}#{upload}#{digest}"))
        try:
            self.db.update_item(
                TableName=self.table, Key=key("UPLOAD#" + owner),
                ConditionExpression="#id = :id AND #state IN (:cancelled, :accepted) AND attribute_exists(#files)",
                UpdateExpression="REMOVE #files, #entries, targetUploadId",
                ExpressionAttributeNames={"#state": "state", "#files": "files", "#id": "id", "#entries": "entries"},
                ExpressionAttributeValues={":id": {"S": upload}, ":cancelled": {"S": "cancelled"},
                                           ":accepted": {"S": "accepted"}})
        except Exception as error:
            # A subsequent upload may already own this account's active slot.
            if code(error) != "ConditionalCheckFailedException":
                raise

    def process(self, row):
        suffix = row["sk"]["S"]
        if row["pk"]["S"] != PENDING or not re.fullmatch(UUID + "#" + UUID, suffix):
            raise ValueError("Invalid pending upload identity")
        owner, upload = suffix.split("#")
        if "nextSweepAt" in row and self.now < number(row, "nextSweepAt"):
            return "waiting"
        closed_pk = "COLLECTION#" + suffix
        closed = self.read(closed_pk)
        if not closed:
            if number(row, "expires") > self.now:
                return "open"
            self.expire(owner, upload, closed_pk)
            closed = self.read(closed_pk)
            if not closed:
                raise RuntimeError("Could not confirm expiry, retaining pending upload")

        # The immutable close record, not a library snapshot, is authoritative.
        accepted = f"accepted/{owner}/{upload}/"
        keep = set()
        state = closed["state"]["S"]
        if state == "accepted":
            for pair in closed["keep"]["L"]:
                name, version = (value["S"] for value in pair["L"])
                if not name.startswith(accepted) or not version or version == "null":
                    raise ValueError("Invalid retained version")
                keep.add((name, version))
            if not keep:
                raise ValueError("Missing accepted versions")
        elif state != "cancelled" or "keep" in closed:
            raise ValueError("Unknown collection closure")

        prep_keys = self.clean(f"staging/{owner}/{upload}/", set())
        self.clean(accepted, keep)
        self.scrub(owner, upload, prep_keys)
        started = number(row, "sweepStarted") if "sweepStarted" in row else self.now
        later = next((started + delay for delay in RECHECK if started + delay > self.now), None)
        if later:
            self.db.update_item(
                TableName=self.table, Key=key(PENDING, suffix), ConditionExpression="attribute_exists(pk)",
                UpdateExpression="SET sweepStarted = if_not_exists(sweepStarted, :start), nextSweepAt = :next",
                ExpressionAttributeValues={":start": n(started), ":next": n(later)})
        else:
            self.db.delete_item(TableName=self.table, Key=key(PENDING, suffix),
                                ConditionExpression="sweepStarted = :start",
                                ExpressionAttributeValues={":start": n(started)})
        return state

    def run(self, context):
        counts = {"failed": 0}
        for row in self.pending():
            if context.get_remaining_time_in_millis() < 20000:
                break
            try:
                state = self.process(row)
            except Exception:
                state = "failed"
            counts[state] = counts.get(state, 0) + 1
        print(json.dumps(counts, sort_keys=True))
        if counts["failed"]:
            raise RuntimeError("Upload cleanup incomplete. Failed entries remain pending.")
        return counts


def handler(event, context):
    import boto3
    from botocore.config import Config
    options = Config(connect_timeout=3, read_timeout=15, retries={"total_max_attempts": 3})
    return Sweep(boto3.client("dynamodb", config=options), boto3.client("s3", config=options),
                 os.environ["STATE_TABLE"], os.environ["UPLOAD_BUCKET"], int(time.time())).run(context)


if __name__ == "__main__":
    import sys
    with zipfile.ZipFile(sys.argv[1], "x") as archive:
        info = zipfile.ZipInfo("sweep.py")
        info.external_attr = 0o100644 << 16
        archive.writestr(info, Path(__file__).read_bytes())
