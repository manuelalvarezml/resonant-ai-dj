"""Private, version-bound upload validation and MP3 preparation. No analysis."""
import base64
from contextlib import closing
from decimal import Decimal
import hashlib
from io import BytesIO
import json
import os
from pathlib import Path
import re
import subprocess
import tempfile
import time
import unicodedata
from uuid import UUID


MAX_BYTES = 1024**3
MAX_SECONDS = 400 * 60
MAX_COVER_BYTES = 64 * 1024
MAX_PIXELS = 4096 * 4096
FORMATS = {".mp3": "mp3", ".m4a": "mov", ".wav": "wav", ".flac": "flac",
           ".aif": "aiff", ".aiff": "aiff"}
BAD_AUDIO = "This audio could not be decoded. Retry with a playable audio file."
FAILED = "Audio preparation failed. Please retry this file."


class Rejected(Exception):
    """Only fixed messages from this class are suitable for the upload UI."""


def validate(event):
    if not isinstance(event, dict) or set(event) != {
        "owner", "uploadId", "sha256", "bytes", "name", "versionId", "attempt"
    }:
        raise ValueError("Invalid preparation request")
    for field in ("owner", "uploadId", "attempt"):
        value = event[field]
        if not isinstance(value, str) or str(UUID(value)) != value:
            raise ValueError("Invalid preparation ID")
    if not isinstance(event["sha256"], str) or not re.fullmatch("[0-9a-f]{64}", event["sha256"]):
        raise ValueError("Invalid preparation checksum")
    version = event["versionId"]
    if not isinstance(version, str) or not version or version == "null" or len(version) > 1024:
        raise ValueError("Missing object version")
    if type(event["bytes"]) is not int or not 0 < event["bytes"] <= MAX_BYTES:
        raise ValueError("Invalid preparation size")
    name = event["name"]
    if (not isinstance(name, str) or not 0 < len(name) <= 512
            or re.search(r"[/\\\x00-\x1f\x7f]", name)):
        raise ValueError("Invalid preparation filename")


def run_tool(command, context, work, *, max_seconds=None):
    # Only the two media tools inherit this minimal environment. In particular,
    # neither gets cloud credentials, network protocols or arbitrary input URLs.
    seconds = context.get_remaining_time_in_millis() / 1000 - 40
    if max_seconds:
        seconds = min(seconds, max_seconds)
    if seconds <= 0:
        raise Rejected("Audio preparation timed out. Retry this file.")
    with tempfile.TemporaryFile(dir=work) as output:
        try:
            subprocess.run(command, check=True, stdin=subprocess.DEVNULL, stdout=output,
                           stderr=subprocess.DEVNULL, cwd=work, timeout=seconds,
                           env={k: os.environ[k] for k in ("PATH", "LD_LIBRARY_PATH") if k in os.environ})
        except subprocess.TimeoutExpired:
            raise Rejected("Audio preparation timed out. Retry this file.") from None
        except subprocess.CalledProcessError:
            raise Rejected(BAD_AUDIO) from None
        output.seek(0)
        data = output.read(128 * 1024 + 1)
        if len(data) > 128 * 1024:
            raise Rejected("Audio metadata is too large.")
        return data


def input_args(path, fmt):
    # Force the declared local demuxer, never auto-open a playlist or side file.
    return ["-hide_banner", "-v", "error", "-max_alloc", "67108864",
            "-max_pixels", str(MAX_PIXELS), "-protocol_whitelist", "file", "-f", fmt, "-i", str(path)]


def metadata(path, fmt, name, context):
    raw = run_tool(["ffprobe", "-select_streams", "a:0", "-show_entries",
                    "stream=codec_name,channels,sample_rate:format_tags=title,artist,album",
                    "-of", "json", *input_args(path, fmt)], context, path.parent)
    values = json.loads(raw)
    streams = values.get("streams", [])
    if len(streams) != 1:
        raise Rejected(BAD_AUDIO)
    codec = streams[0].get("codec_name", "")
    if not (0 < int(streams[0].get("channels", 0)) <= 8
            and 0 < int(streams[0].get("sample_rate", 0)) <= 384000):
        raise Rejected(BAD_AUDIO)
    if ((fmt == "mp3" and codec != "mp3") or (fmt == "mov" and codec not in ("aac", "alac"))
            or (fmt == "flac" and codec != "flac")
            or (fmt in ("wav", "aiff") and not codec.startswith("pcm_"))):
        raise Rejected("Unsupported audio encoding. Choose a standard music file.")
    tags = {k.casefold(): v for k, v in values.get("format", {}).get("tags", {}).items()}

    def clean(text):
        return "".join(c for c in unicodedata.normalize("NFC", text)
                       if unicodedata.category(c)[0] != "C").strip()[:500]

    return {"title": clean(tags.get("title", "")) or clean(Path(name).stem) or "Untitled",
            "artist": clean(tags.get("artist", "")), "album": clean(tags.get("album", ""))}


def decode(source, fmt, context, target=None, tags=None):
    # A duration tag is not proof. Rebuild timestamps from decoded samples,
    # and stop just past the cap even if the input contains a bogus timebase.
    command = ["ffmpeg", "-nostdin", "-xerror", "-err_detect", "explode", "-threads", "1",
               *input_args(source, fmt), "-map", "0:a:0", "-vn", "-sn", "-dn",
               "-af", "asetpts=N/SR/TB", "-t", str(MAX_SECONDS + 1),
               "-stats_period", "60", "-progress", "pipe:1"]
    if target is None:
        command += ["-f", "null", "-"]
    else:
        command += ["-map_metadata", "-1", "-map_chapters", "-1", "-threads", "1",
                    "-c:a", "libmp3lame", "-q:a", "2", "-ac", "2", "-ar", "44100",
                    "-id3v2_version", "3", "-write_xing", "1"]
        for field, value in tags.items():
            if value:
                command += ["-metadata", field + "=" + value]
        command += ["-f", "mp3", str(target)]
    raw = run_tool(command, context, source.parent)
    timings = re.findall(rb"(?m)^out_time_us=(\d+)$", raw)
    if not timings or b"progress=end" not in raw or int(timings[-1]) <= 0:
        raise Rejected(BAD_AUDIO)
    seconds = Decimal(int(timings[-1])) / 1_000_000
    # MP3 encoding can temporarily include padding. Bound the final decoded
    # signal, which is the exact stream both playback and analysis will use.
    if seconds > MAX_SECONDS + (Decimal("0.2") if target else 0):
        raise Rejected("The audio limit is 400 minutes per file.")
    return seconds


def prepare(path, name, context):
    fmt = FORMATS.get(Path(name).suffix.casefold())
    if not fmt:
        raise Rejected("Choose an MP3, M4A, WAV, FLAC or AIFF file.")
    tags = metadata(path, fmt, name, context)
    playable = path
    encoder = "unchanged"
    if fmt != "mp3":
        banner = run_tool(["ffmpeg", "-version"], context, path.parent, max_seconds=5)
        version = re.match(rb"ffmpeg version ([a-zA-Z0-9_.+~-]{1,64})\s", banner)
        if not version:
            raise Rejected(FAILED)
        encoder = f"ffmpeg/{version[1].decode('ascii')} libmp3lame V2 44100Hz stereo ID3v2.3"
        playable = path.parent / "audio.mp3"
        decode(path, fmt, context, playable, tags)
    size = playable.stat().st_size
    if not 0 < size <= MAX_BYTES:
        raise Rejected("The prepared MP3 must be at most 1 GiB.")
    seconds = decode(playable, "mp3", context)
    with playable.open("rb") as audio:
        checksum = hashlib.file_digest(audio, "sha256").hexdigest()
    return playable, {**tags, "seconds": seconds, "bytes": size, "sha256": checksum, "encoder": encoder}


def thumbnail(path, fmt, context):
    # Require an attached picture. A music video, a URL tag or a generic
    # video stream is never a source of artwork.
    raw = run_tool(["ffprobe", "-select_streams", "v", "-show_entries",
                    "stream=index,codec_name,width,height:stream_disposition=attached_pic",
                    "-of", "json", *input_args(path, fmt)], context, path.parent, max_seconds=4)
    for stream in json.loads(raw).get("streams", []):
        if (stream.get("codec_name") not in ("mjpeg", "png")
                or stream.get("disposition", {}).get("attached_pic") != 1):
            continue
        width, height, index = (int(stream.get(key, 0)) for key in ("width", "height", "index"))
        if not (2 <= width <= 4096 and 2 <= height <= 4096 and 0 <= index < 128):
            continue
        for size, quality in ((320, 5), (224, 9)):
            edge = min(max(width, height), size)
            scale = f"scale={edge}:{edge}:force_original_aspect_ratio=decrease:force_divisible_by=2,setsar=1"
            image = run_tool(["ffmpeg", "-nostdin", "-xerror", "-threads", "1", "-filter_threads", "1",
                              *input_args(path, fmt), "-map", f"0:{index}", "-an", "-sn", "-dn",
                              "-map_metadata", "-1", "-map_chapters", "-1", "-frames:v", "1",
                              "-vf", scale, "-threads", "1", "-c:v", "mjpeg", "-q:v", str(quality),
                              "-pix_fmt", "yuvj420p", "-flags:v", "+bitexact", "-f", "image2pipe", "pipe:1"],
                             context, path.parent, max_seconds=4)
            if len(image) <= MAX_COVER_BYTES and image.startswith(b"\xff\xd8\xff") and image.endswith(b"\xff\xd9"):
                return image
        break
    return None


def artwork(s3, bucket, key, path, name, context, created):
    # Leave ample time for the mandatory attempt-fenced result write.
    if context.get_remaining_time_in_millis() < 110000:
        return None
    image = thumbnail(path, FORMATS[Path(name).suffix.casefold()], context)
    if not image:
        return None
    digest = hashlib.sha256(image).digest()
    check = base64.b64encode(digest).decode()
    reply = s3.put_object(Bucket=bucket, Key=key, Body=BytesIO(image), ContentLength=len(image),
                          ContentType="image/jpeg", ChecksumSHA256=check,
                          ServerSideEncryption="AES256", CacheControl="private,no-store")
    version = reply.get("VersionId")
    if not version or version == "null":
        return None
    handle = dict(Bucket=bucket, Key=key, VersionId=version)
    if reply.get("ChecksumSHA256") != check:
        s3.delete_object(**handle)
        return None
    created.append(handle)
    return dict(key=key, versionId=version, sha256=digest.hex(), bytes=len(image))


def download(s3, bucket, event, key, path):
    response = s3.get_object(Bucket=bucket, Key=key, VersionId=event["versionId"])
    digest = hashlib.sha256()
    with closing(response["Body"]) as body, path.open("xb") as original:
        if response.get("VersionId") != event["versionId"] or response["ContentLength"] != event["bytes"]:
            raise Rejected("The upload changed. Retry this file.")
        while chunk := body.read(1024 * 1024):
            if original.tell() + len(chunk) > event["bytes"]:
                raise Rejected("The upload changed. Retry this file.")
            original.write(chunk)
            digest.update(chunk)
        if original.tell() != event["bytes"] or digest.hexdigest() != event["sha256"]:
            raise Rejected("The upload checksum did not match. Retry this file.")


def upload(s3, bucket, key, path, result):
    checksum = base64.b64encode(bytes.fromhex(result["sha256"])).decode()
    with path.open("rb") as body:
        reply = s3.put_object(Bucket=bucket, Key=key, Body=body, ContentLength=result["bytes"],
                              ContentType="audio/mpeg", ChecksumSHA256=checksum,
                              ServerSideEncryption="AES256", CacheControl="private,no-store")
    version = reply.get("VersionId")
    if not version or version == "null" or reply.get("ChecksumSHA256") != checksum:
        raise Rejected(FAILED)
    return version


def copy_verified(s3, bucket, source, version, dest, checksum, mime, created):
    # A versioned destination key can be shared by equivalent conversions.
    # Always name the version on both sides; no read resolves "latest".
    response = s3.copy_object(
        Bucket=bucket, Key=dest,
        CopySource={"Bucket": bucket, "Key": source, "VersionId": version},
        MetadataDirective="REPLACE", ContentType=mime, CacheControl="private,no-store",
        ServerSideEncryption="AES256", ChecksumAlgorithm="SHA256")
    new_version = response.get("VersionId")
    if not new_version or new_version == "null":
        raise Rejected(FAILED)
    created.append(dict(Bucket=bucket, Key=dest, VersionId=new_version))
    expected = base64.b64encode(bytes.fromhex(checksum)).decode()
    if (response.get("CopySourceVersionId") != version or
            response.get("CopyObjectResult", {}).get("ChecksumSHA256") != expected):
        raise Rejected(FAILED)
    return new_version


def conditional(error):
    return getattr(error, "response", {}).get("Error", {}).get("Code") == "ConditionalCheckFailedException"


def execute(event, context, *, table, s3, bucket):
    validate(event)
    owner, uid, digest = event["owner"], event["uploadId"], event["sha256"]
    prefix = f"staging/{owner}/{uid}/{digest}/"
    key = {"pk": f"PREP#{owner}#{uid}#{digest}", "sk": "META"}
    condition = "#attempt = :attempt AND #status = :preparing"
    names = {"#attempt": "attempt", "#status": "status"}
    values = {":attempt": event["attempt"], ":preparing": "preparing"}
    # Lambda can deliver the same event more than once. A lease prevents
    # concurrent conversions, expires on interruption and is unique per attempt.
    now = int(time.time())
    lease = context.aws_request_id
    try:
        table.update_item(Key=key, UpdateExpression="SET prepLease = :lease, prepUntil = :until, prepAttempt = :attempt",
                          ConditionExpression=condition + " AND (attribute_not_exists(prepLease) OR prepUntil < :now OR prepAttempt <> :attempt)",
                          ExpressionAttributeNames=names, ExpressionAttributeValues={
                              **values, ":lease": lease, ":now": now,
                              ":until": now + context.get_remaining_time_in_millis() // 1000 + 10})
    except Exception as error:
        if conditional(error):
            return {"ignored": True}
        raise

    created = []
    try:
        with tempfile.TemporaryDirectory(prefix="prepare-") as work:
            original = Path(work) / "source"
            source_key, version = prefix + "source", event["versionId"]
            download(s3, bucket, event, source_key, original)
            playable, result = prepare(original, event["name"], context)
            if playable != original:
                source_key = prefix + "audio.mp3"
                version = upload(s3, bucket, source_key, playable, result)
                created.append(dict(Bucket=bucket, Key=source_key, VersionId=version))
            # These remain private until the API commits the entire collection.
            accepted = f"accepted/{owner}/{uid}/"
            mp3_key = accepted + result["sha256"] + ".mp3"
            mp3_version = copy_verified(s3, bucket, source_key, version, mp3_key,
                                        result["sha256"], "audio/mpeg", created)
            original_key, original_version = mp3_key, mp3_version
            if playable != original:
                original_key = accepted + "originals/" + digest
                original_version = copy_verified(s3, bucket, prefix + "source", event["versionId"],
                                                 original_key, digest, "application/octet-stream", created)
            result.update(sourceKey=mp3_key, versionId=mp3_version,
                          originalKey=original_key, originalVersionId=original_version)
            try:
                cover = artwork(s3, bucket, accepted + "artwork/" + result["sha256"] + ".jpg",
                                original, event["name"], context, created)
                if cover:
                    result["artwork"] = cover
            except Exception:
                # Optional cover failure must not block verified audio. The
                # collection sweeper discards any unacknowledged versions.
                pass
        status, field, payload = "ready", "result", result
    except Exception as error:
        # FFmpeg errors and provider messages may include private file details.
        status, field, payload = "failed", "error", str(error) if isinstance(error, Rejected) else FAILED
    other = "error" if field == "result" else "result"
    try:
        table.update_item(Key=key, UpdateExpression="SET #status = :status, #field = :data REMOVE #other, prepLease, prepUntil, prepAttempt",
                          ConditionExpression=condition + " AND prepLease = :lease",
                          ExpressionAttributeNames={**names, "#field": field, "#other": other},
                          ExpressionAttributeValues={**values, ":status": status, ":lease": lease, ":data": payload})
    except Exception as error:
        if not conditional(error):
            raise
        # A timed-out response can conceal a successful first write. Never
        # delete an accepted version, nor a newer retry's output.
        if created:
            row = table.get_item(Key=key, ConsistentRead=True).get("Item", {})
            received = row.get("result") or {}
            if status != "ready" or received.get("versionId") != payload.get("versionId"):
                for version in created:
                    s3.delete_object(**version)
        return {"ignored": True}
    if status == "failed":
        for version in created:
            s3.delete_object(**version)
    return {"status": status}


def handler(event, context):
    import boto3
    from botocore.config import Config
    options = Config(connect_timeout=4, read_timeout=30, retries={"total_max_attempts": 3})
    return execute(event, context, s3=boto3.client("s3", config=options),
                   table=boto3.resource("dynamodb", config=options).Table(os.environ["STATE_TABLE"]),
                   bucket=os.environ["UPLOAD_BUCKET"])
