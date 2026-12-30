"""Dedicated private upload state and versioned media storage."""
import json


def template():
    bucket = {"Ref": "Uploads"}
    arn = {"Fn::GetAtt": ["Uploads", "Arn"]}
    return {
        "Resources": {
            "UploadState": {
                "Type": "AWS::DynamoDB::Table", "DeletionPolicy": "Retain",
                "UpdateReplacePolicy": "Retain",
                "Properties": {
                    "TableName": "resonant-uploads",
                    "BillingMode": "PAY_PER_REQUEST",
                    "AttributeDefinitions": [{"AttributeName": k, "AttributeType": "S"} for k in ("pk", "sk")],
                    "KeySchema": [{"AttributeName": "pk", "KeyType": "HASH"},
                                  {"AttributeName": "sk", "KeyType": "RANGE"}],
                    "SSESpecification": {"SSEEnabled": True, "SSEType": "KMS"},
                    "PointInTimeRecoverySpecification": {"PointInTimeRecoveryEnabled": True},
                    "TimeToLiveSpecification": {"AttributeName": "ttl", "Enabled": True},
                    "DeletionProtectionEnabled": True,
                }},
            "Uploads": {
                "Type": "AWS::S3::Bucket", "DeletionPolicy": "Retain",
                "UpdateReplacePolicy": "Retain",
                "Properties": {
                    "BucketName": {"Fn::Sub": "resonant-uploads-${AWS::AccountId}-${AWS::Region}"},
                    "OwnershipControls": {"Rules": [{"ObjectOwnership": "BucketOwnerEnforced"}]},
                    "PublicAccessBlockConfiguration": dict(BlockPublicAcls=True, BlockPublicPolicy=True,
                                                           IgnorePublicAcls=True, RestrictPublicBuckets=True),
                    "VersioningConfiguration": {"Status": "Enabled"},
                    "BucketEncryption": {"ServerSideEncryptionConfiguration": [
                        {"ServerSideEncryptionByDefault": {"SSEAlgorithm": "AES256"}}]},
                    "CorsConfiguration": {"CorsRules": [
                        {"AllowedOrigins": ["https://resonant.lat"], "AllowedMethods": ["PUT", "GET", "HEAD"],
                         "AllowedHeaders": ["content-type", "range", "x-amz-checksum-sha256"],
                         "ExposedHeaders": ["ETag", "Content-Range", "Accept-Ranges"], "MaxAge": 300}]},
                    "LifecycleConfiguration": {"Rules": [
                        {"Status": "Enabled", "Prefix": "staging/", "ExpirationInDays": 3,
                         "NoncurrentVersionExpiration": {"NoncurrentDays": 1},
                         "AbortIncompleteMultipartUpload": {"DaysAfterInitiation": 2}}]}
                }},
            "SecureTransport": {
                "Type": "AWS::S3::BucketPolicy",
                "Properties": {"Bucket": bucket, "PolicyDocument": {"Version": "2012-10-17", "Statement": [
                    {"Effect": "Deny", "Principal": "*", "Action": "s3:*",
                     "Resource": [arn, {"Fn::Sub": "${Uploads.Arn}/*"}],
                     "Condition": {"Bool": {"aws:SecureTransport": "false"}}}]}}}
        },
        "Outputs": {"Bucket": {"Value": bucket}, "StateTable": {"Value": {"Ref": "UploadState"}}}
    }


if __name__ == "__main__":
    print(json.dumps(template()))
