"""Limited production operations. All private state stays in the AWS account."""
import base64
import json
import mimetypes
import os
import time
import uuid
from urllib.request import urlopen

from .build import digest, encode, overlay, require, sha


def fn(name):
    return "resonant-runtime-" + name


class Cloud:
    def __init__(self):
        import boto3
        self.s3 = boto3.client("s3")
        self.cf = boto3.client("cloudfront", region_name="us-east-1")
        self.lam = boto3.client("lambda")
        self.ecr = boto3.client("ecr")
        self.ssm = boto3.client("ssm")
        self.artifact = os.environ["ARTIFACT"]
        self.media = os.environ["MEDIA"]
        self.cdn = os.environ["DISTRIBUTION"]

    def read(self, key, public=False, version=None):
        options = {"VersionId": version} if version else {}
        obj = self.s3.get_object(Bucket=self.media if public else self.artifact, Key=key, **options)
        return obj["Body"].read(), obj["ETag"], obj["VersionId"]

    def write(self, key, body, public=False, etag=None):
        args = {"IfMatch": etag} if etag else {"IfNoneMatch": "*"}
        if public:
            cache = ("public,max-age=31536000,immutable" if key.startswith("app/releases/") else
                     "no-store" if key.startswith("login/") else "no-cache,max-age=0,must-revalidate")
            mime = "text/javascript" if key.endswith((".js", ".mjs")) else mimetypes.guess_type(key)[0]
            args.update(CacheControl=cache, ContentType=mime or "application/octet-stream")
        check = base64.b64encode(bytes.fromhex(sha(body))).decode()
        try:
            obj = self.s3.put_object(Bucket=self.media if public else self.artifact, Key=key, Body=body,
                                     ServerSideEncryption="AES256", ChecksumSHA256=check, **args)
            return obj["VersionId"]
        except self.s3.exceptions.ClientError as error:
            if etag or error.response["ResponseMetadata"]["HTTPStatusCode"] != 412:
                raise
            old, _, version = self.read(key, public)
            require(old == body, "Conflicting immutable object")
            return version

    def refresh(self, keys):
        if not keys:
            return
        paths = ["/" + k for k in keys] + ["/"]
        batch = {"Paths": {"Quantity": len(paths), "Items": paths}, "CallerReference": str(uuid.uuid4())}
        inv = self.cf.create_invalidation(DistributionId=self.cdn, InvalidationBatch=batch)["Invalidation"]
        for _ in range(85):
            if self.cf.get_invalidation(DistributionId=self.cdn, Id=inv["Id"])["Invalidation"]["Status"] == "Completed":
                return
            time.sleep(3)
        raise TimeoutError("CDN refresh")

    def secret(self, name):
        return self.ssm.get_parameter(Name=name, WithDecryption=True)["Parameter"]["Value"]

    def alias(self, service):
        alias = self.lam.get_alias(FunctionName=fn(service), Name="live")
        require(not alias.get("RoutingConfig", {}).get("AdditionalVersionWeights"), "Unexpected weighted alias")
        return alias

    def switch(self, service, revision, version):
        self.lam.update_alias(FunctionName=fn(service), Name="live", RevisionId=revision, FunctionVersion=version)

    def config(self, service, version="live"):
        return self.lam.get_function_configuration(FunctionName=fn(service), Qualifier=version)

    def guard(self, state):
        for service, version in state["aliases"].items():
            require(self.alias(service)["FunctionVersion"] == version, "Unexpected live alias")
        self.signer(state, "live")
        group = self.cf.get_key_group(Id=state["group"])["KeyGroup"]["KeyGroupConfig"]
        require(group["Items"] == [state["signer"]], "Unexpected key group")
        rules = self.cf.get_distribution_config(Id=self.cdn)["DistributionConfig"]["CacheBehaviors"]["Items"]
        for path in ("library/*", "media/*", "mixes/*"):
            rule = next(r for r in rules if r["PathPattern"].lstrip("/") == path)
            keys = rule["TrustedKeyGroups"]
            require(keys["Enabled"] and keys["Items"] == [state["group"]], "Media protection changed")

    def signer(self, state, version):
        env = self.config("api", version)["Environment"]["Variables"]
        require(env["RESONANT_KEY_PAIR_ID"] == state["signer"], "Unexpected signer")

    def image(self, uri, delta):
        base, current = uri.split("@")
        repo = base.split("/", 1)[1]
        old = self.ecr.batch_get_image(repositoryName=repo, imageIds=[{"imageDigest": current}])["images"][0]
        require(digest(old["imageManifest"].encode()) == current, "Unexpected base")
        manifest = json.loads(old["imageManifest"])
        d = manifest["config"]["digest"]
        url = self.ecr.get_download_url_for_layer(repositoryName=repo, layerDigest=d)["downloadUrl"]
        with urlopen(url, timeout=20) as res:
            cfg = res.read()
        require(digest(cfg) == d, "Invalid config")
        updated, config, layer = overlay(manifest, json.loads(cfg), delta)
        for blob in (layer, config):
            d = digest(blob)
            layers = self.ecr.batch_check_layer_availability(repositoryName=repo, layerDigests=[d])["layers"]
            if any(i["layerAvailability"] == "AVAILABLE" for i in layers):
                continue
            require(len(blob) < 5*1024**2, "Runtime overlay too large")
            upload = self.ecr.initiate_layer_upload(repositoryName=repo)["uploadId"]
            self.ecr.upload_layer_part(repositoryName=repo, uploadId=upload, partFirstByte=0,
                                       partLastByte=len(blob)-1, layerPartBlob=blob)
            self.ecr.complete_layer_upload(repositoryName=repo, uploadId=upload, layerDigests=[d])
        tag = "release-" + sha(updated)[:24]
        try:
            self.ecr.put_image(repositoryName=repo, imageManifest=updated.decode(), imageTag=tag)
        except (self.ecr.exceptions.ImageAlreadyExistsException, self.ecr.exceptions.ImageTagAlreadyExistsException):
            pass
        new = self.ecr.batch_get_image(repositoryName=repo, imageIds=[{"imageTag": tag}])["images"][0]
        require(new["imageId"]["imageDigest"] == digest(updated), "Incorrect image")
        return base + "@" + digest(updated)

    def publish(self, service, state, **code):
        latest = self.config(service, "$LATEST")
        live = self.config(service)
        for field in ("Environment", "Role", "Architectures", "Handler", "Runtime", "Layers", "ImageConfigResponse"):
            require(live.get(field) == latest.get(field), "Runtime configuration differs")
        result = self.lam.update_function_code(FunctionName=fn(service), RevisionId=latest["RevisionId"],
                                               Publish=True, **code)
        version = result["Version"]
        require(version.isdigit(), "Unpublished Lambda")
        for _ in range(90):
            if self.config(service, version)["State"] == "Active":
                break
            time.sleep(2)
        else:
            raise TimeoutError("Lambda activation")
        if service == "api":
            require(result["CodeSha256"] == base64.b64encode(bytes.fromhex(state["apiHash"])).decode(),
                    "API code mismatch")
            self.signer(state, version)
            event = {"rawPath": "/api/mixes", "headers": {"x-resonant-origin": self.secret(os.environ["ORIGIN"]),
                     "origin": "https://resonant.lat"}, "requestContext": {"http": {"method": "GET",
                     "sourceIp": "192.0.2.55"}}, "cookies": [], "body": ""}
        else:
            image = self.lam.get_function(FunctionName=fn(service), Qualifier=version)["Code"]["ResolvedImageUri"]
            require(image == code["ImageUri"], "Worker image mismatch")
            event = {"jobId": str(uuid.uuid4()), "releaseId": state["release"]}
        response = self.lam.invoke(FunctionName=fn(service), Qualifier=version, Payload=encode(event))
        require("FunctionError" not in response, "Candidate invocation failed")
        probe = json.load(response["Payload"])
        require({"api": probe.get("statusCode") == 401, "mix": probe.get("ignored") is True,
                 "worker": probe.get("status") == "not_claimed"}[service], "Candidate probe failed")
        return version
