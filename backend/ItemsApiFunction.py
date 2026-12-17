import json
import os
import uuid
from datetime import datetime, timezone

import boto3
from boto3.dynamodb.conditions import Key
from botocore.config import Config
from botocore.exceptions import ClientError

REGION = os.environ["AWS_REGION"]
UPLOADS_BUCKET = os.environ["UPLOADS_BUCKET"]
ITEMS_TABLE = os.environ["ITEMS_TABLE"]
REPORT_TYPE_GSI = os.environ["REPORT_TYPE_GSI"]

dynamodb = boto3.resource("dynamodb", region_name=REGION)
table = dynamodb.Table(ITEMS_TABLE)

# Regional S3v4 endpoint avoids 307 redirects that break browser CORS on PUT
s3 = boto3.client(
    "s3",
    region_name=REGION,
    endpoint_url=f"https://s3.{REGION}.amazonaws.com",
    config=Config(signature_version="s3v4"),
)

ALLOWED_CONTENT_TYPES = {
    "image/jpeg": "jpg",
    "image/png": "png",
    "image/webp": "webp",
}


def response(status_code, body):
    return {
        "statusCode": status_code,
        "headers": {"Content-Type": "application/json"},
        "body": json.dumps(body, default=str),
    }


def get_user_sub(event):
    claims = (
        event.get("requestContext", {})
        .get("authorizer", {})
        .get("jwt", {})
        .get("claims", {})
    )
    return claims.get("sub")


def attach_presigned_get_url(item):
    key = item.get("imageKey")
    if key:
        item["imageUrl"] = s3.generate_presigned_url(
            "get_object",
            Params={"Bucket": UPLOADS_BUCKET, "Key": key},
            ExpiresIn=3600,
        )
    return item


def handle_get_items(event):
    params = event.get("queryStringParameters") or {}
    req_type = (params.get("type") or "ALL").upper()

    types_to_query = [req_type] if req_type in ("LOST", "FOUND") else ["LOST", "FOUND"]
    items = []

    for rtype in types_to_query:
        res = table.query(
            IndexName=REPORT_TYPE_GSI,
            KeyConditionExpression=Key("reportType").eq(rtype),
            ScanIndexForward=False,
            Limit=50,
        )
        items.extend(res.get("Items", []))

    items.sort(key=lambda x: x.get("createdAt", ""), reverse=True)
    items = [attach_presigned_get_url(item) for item in items]
    return response(200, {"items": items})


def handle_post_item(event):
    user_sub = get_user_sub(event)
    if not user_sub:
        return response(401, {"error": "Unauthorized"})

    body = json.loads(event.get("body") or "{}")
    report_type = (body.get("reportType") or "").upper()
    title = (body.get("title") or "").strip()
    location = (body.get("location") or "").strip()
    description = (body.get("description") or "").strip()
    content_type = body.get("contentType", "")

    if report_type not in ("LOST", "FOUND"):
        return response(400, {"error": "reportType must be LOST or FOUND"})
    if not title or not location:
        return response(400, {"error": "title and location are required"})
    if content_type not in ALLOWED_CONTENT_TYPES:
        return response(400, {"error": "Unsupported image contentType"})

    item_id = f"itm_{uuid.uuid4().hex[:8]}"
    ext = ALLOWED_CONTENT_TYPES[content_type]
    image_key = f"uploads/{item_id}.{ext}"
    created_at = datetime.now(timezone.utc).isoformat().replace("+00:00", "Z")

    table.put_item(
        Item={
            "itemId": item_id,
            "reportType": report_type,
            "status": "PENDING_UPLOAD",
            "title": title[:80],
            "location": location[:100],
            "description": description[:400],
            "userId": user_sub,
            "imageKey": image_key,
            "aiLabels": [],
            "createdAt": created_at,
        }
    )

    upload_url = s3.generate_presigned_url(
        "put_object",
        Params={
            "Bucket": UPLOADS_BUCKET,
            "Key": image_key,
            "ContentType": content_type,
        },
        ExpiresIn=300,
    )

    return response(201, {"itemId": item_id, "uploadUrl": upload_url})


def handle_patch_item(event):
    user_sub = get_user_sub(event)
    if not user_sub:
        return response(401, {"error": "Unauthorized"})

    item_id = (event.get("pathParameters") or {}).get("id")
    body = json.loads(event.get("body") or "{}")
    new_status = (body.get("status") or "RESOLVED").upper()

    if not item_id or new_status not in ("RESOLVED", "CLAIMED"):
        return response(400, {"error": "Invalid itemId or status"})

    try:
        table.update_item(
            Key={"itemId": item_id},
            UpdateExpression="SET #s = :status",
            ConditionExpression="attribute_exists(itemId) AND userId = :uid",
            ExpressionAttributeNames={"#s": "status"},
            ExpressionAttributeValues={
                ":status": new_status,
                ":uid": user_sub,
            },
        )
    except ClientError as exc:
        if exc.response["Error"]["Code"] == "ConditionalCheckFailedException":
            return response(403, {"error": "Only the original poster can resolve this item"})
        raise

    return response(200, {"itemId": item_id, "status": new_status})


def lambda_handler(event, context):
    route = event.get("routeKey")
    try:
        if route == "GET /items":
            return handle_get_items(event)
        if route == "POST /items":
            return handle_post_item(event)
        if route == "PATCH /items/{id}":
            return handle_patch_item(event)
        return response(404, {"error": f"Route not found: {route}"})
    except Exception as exc:
        print(f"Unhandled error: {exc}")
        return response(500, {"error": "Internal server error"})