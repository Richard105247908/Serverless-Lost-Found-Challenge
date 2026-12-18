import json
import os
from urllib.parse import unquote_plus

import boto3
from boto3.dynamodb.conditions import Key

REGION = os.environ["AWS_REGION"]
ITEMS_TABLE = os.environ["ITEMS_TABLE"]
REPORT_TYPE_GSI = os.environ["REPORT_TYPE_GSI"]

dynamodb = boto3.resource("dynamodb", region_name=REGION)
table = dynamodb.Table(ITEMS_TABLE)
rekognition = boto3.client("rekognition", region_name=REGION)


def extract_item_id(key: str) -> str:
    # Expected object key format: uploads/<itemId>.<ext>
    filename = key.rsplit("/", 1)[-1]
    return filename.rsplit(".", 1)[0]


def find_potential_matches(current_item: dict, labels: list[str]) -> list[dict]:
    current_type = current_item.get("reportType")
    opposing_type = "FOUND" if current_type == "LOST" else "LOST"
    label_set = {lbl.lower() for lbl in labels}

    if not label_set or opposing_type not in ("LOST", "FOUND"):
        return []

    res = table.query(
        IndexName=REPORT_TYPE_GSI,
        KeyConditionExpression=Key("reportType").eq(opposing_type),
        ScanIndexForward=False,
        Limit=50,
    )

    matches = []
    for candidate in res.get("Items", []):
        if candidate.get("status") != "OPEN":
            continue
        cand_labels = {str(lbl).lower() for lbl in candidate.get("aiLabels", [])}
        overlap = sorted(label_set & cand_labels)
        if len(overlap) >= 2:
            matches.append(
                {
                    "candidateItemId": candidate.get("itemId"),
                    "title": candidate.get("title"),
                    "location": candidate.get("location"),
                    "overlappingLabels": overlap,
                }
            )
    return matches


def lambda_handler(event, context):
    for record in event.get("Records", []):
        bucket = record["s3"]["bucket"]["name"]
        key = unquote_plus(record["s3"]["object"]["key"])
        item_id = extract_item_id(key)

        existing = table.get_item(Key={"itemId": item_id}).get("Item")
        if not existing:
            print(f"No DynamoDB item found for key={key}, itemId={item_id}")
            continue

        rek_res = rekognition.detect_labels(
            Image={"S3Object": {"Bucket": bucket, "Name": key}},
            MaxLabels=8,
            MinConfidence=80.0,
        )

        ai_labels = [
            lbl["Name"]
            for lbl in rek_res.get("Labels", [])
            if lbl.get("Name")
        ]

        table.update_item(
            Key={"itemId": item_id},
            UpdateExpression="SET aiLabels = :labels, #s = :status",
            ExpressionAttributeNames={"#s": "status"},
            ExpressionAttributeValues={
                ":labels": ai_labels,
                ":status": "OPEN",
            },
        )

        matches = find_potential_matches(existing, ai_labels)
        print(
            json.dumps(
                {
                    "itemId": item_id,
                    "aiLabels": ai_labels,
                    "matchesFound": len(matches),
                    "matches": matches,
                }
            )
        )

    return {"statusCode": 200, "processed": len(event.get("Records", []))}