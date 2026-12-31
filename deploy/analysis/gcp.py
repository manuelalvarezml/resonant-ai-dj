"""Compute Engine REST adapter. Only short-lived workload federation credentials."""
import json
import os
import re

from .artifacts import require

ZONE = "us-central1-a"
TYPE = "c4d-standard-16"


class Compute:
    def __init__(self, env=os.environ):
        from google.auth import aws
        from google.auth.transport.requests import AuthorizedSession
        project = env["PROJECT"]
        self.env = env
        self.project = project
        self.root = f"https://compute.googleapis.com/compute/v1/projects/{project}"
        self.zone = f"{self.root}/zones/{ZONE}"
        self.api = AuthorizedSession(aws.Credentials.from_info(
            json.loads(env["GCP_FEDERATION"]), scopes=["https://www.googleapis.com/auth/cloud-platform"]))

    def request(self, url, method="GET", *, optional=False, data=None):
        response = self.api.request(method, url, timeout=25, json=data)
        if response.status_code == 404 and optional:
            return None
        response.raise_for_status()
        return response.json()

    def preflight(self):
        info = self.request(f"https://cloudbilling.googleapis.com/v1/projects/{self.project}/billingInfo")
        require(info.get("billingEnabled") and info["billingAccountName"] == self.env["TRIAL_ACCOUNT"])
        quota = self.request(self.root)["quotas"]
        require(any(q["metric"] == "CPUS_ALL_REGIONS" and q["limit"] - q["usage"] >= 16 for q in quota))
        # Pin the immutable numeric image identity as well as its name.
        image = self.request(self.root + "/global/images/" + self.env["IMAGE"])
        require(image["id"] == self.env["IMAGE_ID"] and image["status"] == "READY")

    def resources(self, name):
        require(re.fullmatch("resonant-trial-[a-f0-9-]{36}", name))
        return tuple(self.request(self.zone + "/" + kind + "/" + name, optional=True)
                     for kind in ("instances", "disks"))

    def start(self, pool, now):
        name = pool["instance"]
        labels = {"component": "resonant-analysis", "run": pool["requestId"]}
        image = self.root + "/global/images/" + self.env["IMAGE"]
        body = dict(name=name, labels=labels, machineType=f"zones/{ZONE}/machineTypes/{TYPE}",
                    scheduling=dict(automaticRestart=False, instanceTerminationAction="DELETE",
                                    maxRunDuration=dict(seconds=str(pool["deadline"] - now))),
                    disks=[dict(boot=True, autoDelete=True, initializeParams=dict(
                        diskName=name, diskSizeGb="80", labels=labels, sourceImage=image,
                        diskType=f"zones/{ZONE}/diskTypes/hyperdisk-balanced",
                        provisionedIops="3000", provisionedThroughput="140"))],
                    networkInterfaces=[dict(subnetwork="regions/us-central1/subnetworks/" + self.env["SUBNET"],
                                            accessConfigs=[dict(type="ONE_TO_ONE_NAT", name="External NAT")])],
                    serviceAccounts=[dict(email=self.env["WORKER_SERVICE_ACCOUNT"],
                                          scopes=["https://www.googleapis.com/auth/cloud-platform"])],
                    metadata=dict(items=[dict(key=k, value=v) for k, v in {
                        "block-project-ssh-keys": "TRUE", "resonant-role": self.env["WORKER_ROLE"],
                        "resonant-broker": self.env["BROKER_ARN"], "resonant-run": pool["requestId"],
                    }.items()]))
        self.request(self.zone + "/instances?requestId=" + pool["requestId"], "POST", data=body)

    def valid(self, instance, pool):
        scheduling = instance["scheduling"]
        disks = instance["disks"]
        return (instance["status"] in ("RUNNING", "PROVISIONING", "STAGING")
                and instance["labels"]["run"] == pool["requestId"]
                and instance["machineType"].endswith("/" + TYPE)
                and instance["serviceAccounts"][0]["email"] == self.env["WORKER_SERVICE_ACCOUNT"]
                and scheduling["instanceTerminationAction"] == "DELETE"
                and int(scheduling["maxRunDuration"]["seconds"]) <= pool["deadline"] - pool["started"]
                and not scheduling.get("automaticRestart") and len(disks) == 1
                and disks[0]["autoDelete"] and disks[0]["source"].endswith("/" + pool["instance"]))

    def delete(self, name, instance, disk):
        resource = instance or disk
        require(resource["name"] == name and resource["labels"]["run"] == name.removeprefix("resonant-trial-")
                and resource["labels"]["component"] == "resonant-analysis")
        if not instance:
            require(not disk.get("users"))
        if resource.get("status") not in ("STOPPING", "DELETING"):
            self.request(self.zone + ("/instances/" if instance else "/disks/") + name,
                         "DELETE", optional=True)
