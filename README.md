# FindBack — AWS Serverless Lost & Found

A pay-per-use, event-driven Lost & Found web application built on AWS. Users can sign in securely, report lost or found items with photos, browse and filter listings, and have uploaded images automatically tagged and matched in the background using Amazon Rekognition.

---

## Key Features

- **Zero-Server Static Frontend:** Vanilla HTML, CSS, and JavaScript hosted on a private Amazon S3 bucket behind Amazon CloudFront (HTTPS + Origin Access Control).
- **Passwordless-Ready Auth (OAuth 2.0 + PKCE):** Browser-native Amazon Cognito Managed Login using the Web Crypto API—no frontend AWS SDK or client secret required.
- **Direct-to-S3 Photo Uploads:** Uses short-lived S3 presigned `PUT` URLs to bypass API Gateway's 10 MB payload limit and prevent upload race conditions (`PENDING_UPLOAD` → `OPEN`).
- **Event-Driven AI Tagging & Matching:** Asynchronous background worker triggered by S3 uploads calls **Amazon Rekognition (`DetectLabels`)**, stores confidence-filtered tags in DynamoDB, and checks opposing `LOST`/`FOUND` posts for potential matches.
- **Automated Match Alerts:** Sends private notification emails via **Amazon SES** without exposing user contact information publicly.

---

## Architecture Overview

This project uses a **2-Lambda split** to separate fast, user-facing HTTP requests from heavier background AI processing:

| Layer | AWS Service | Role |
|---|---|---|
| **Frontend** | Amazon S3 + CloudFront (OAC) | Serves static `index.html`, `styles.css`, and `app.js` over HTTPS from a private bucket |
| **Authentication** | Amazon Cognito | User Pool + Managed Login (OAuth 2.0 Authorization Code + PKCE) issuing JWTs |
| **API** | API Gateway (HTTP API) | Routes `GET /items`, `POST /items`, and `PATCH /items/{id}` with a Cognito JWT authorizer |
| **Sync Compute** | AWS Lambda (`ItemsApiFunction`) | ARM64 · CRUD operations, JWT `sub` ownership checks, and S3 presigned `PUT` URL generation |
| **Async Compute** | AWS Lambda (`ImageMatcherFunction`) | ARM64 · Triggered by S3 `ObjectCreated` (optionally buffered via SQS + DLQ) for Rekognition & matching |
| **Database** | Amazon DynamoDB | On-Demand `Items` table with GSI `reportType-createdAt-index` and 90-day TTL |
| **Media Storage** | Amazon S3 (Uploads Bucket) | Private bucket storing photos under `uploads/{itemId}.jpg` with CORS and 90-day Lifecycle rules |
| **AI / Vision** | Amazon Rekognition | Auto-extracts object labels (`DetectLabels`, confidence ≥ 80%) |
| **Notifications** | Amazon SES | Sends match alert emails to reporters |

### Upload & Matching Flow

1. **Report Creation (Sync):** User submits item details → `POST /items` invokes `ItemsApiFunction` → writes DynamoDB record with `status: "PENDING_UPLOAD"` → returns a 5-minute S3 presigned `PUT` URL.
2. **Direct Photo Upload:** Browser uploads the image directly to S3 (`uploads/{itemId}.jpg`).
3. **AI Tagging & Matching (Async):** S3 `ObjectCreated` triggers `ImageMatcherFunction` → calls Rekognition `DetectLabels` → saves `aiLabels` to DynamoDB and flips `status` to `"OPEN"` → queries opposing open reports for overlapping tags and locations → sends an SES email on strong matches.

---

## DynamoDB Data Model

**Table:** `Items`  
**Primary Key:** `itemId` (String, Partition Key)  
**Global Secondary Index (`reportType-createdAt-index`):** `reportType` (Partition Key, String) + `createdAt` (Sort Key, String), Projection: `ALL`

```json
{
  "itemId": "itm_9f82a1",
  "reportType": "FOUND",
  "status": "OPEN",
  "title": "Black wireless earbuds case",
  "location": "King's Cross Station",
  "description": "Found near the ticket machines.",
  "userId": "cognito-sub-uuid",
  "imageKey": "uploads/itm_9f82a1.jpg",
  "aiLabels": ["Electronics", "Headphones", "Black"],
  "createdAt": "2026-12-16T14:30:00Z"
}
```

---

## Project Structure

```text
.
├── frontend/
│   ├── index.html          # Main UI & report modal
│   ├── styles.css          # Responsive styling
│   └── app.js              # Cognito PKCE auth, API client, direct S3 upload & Demo Mode
├── backend/
│   ├── items_api/          # Lambda 1: ItemsApiFunction (CRUD + presigned URLs)
│   └── image_matcher/      # Lambda 2: ImageMatcherFunction (Rekognition + matching + SES)
└── README.md
```

---

## Setup & Deployment

### 1. Frontend Hosting (S3 + CloudFront)
1. Create a private S3 bucket (leave **Block all public access** enabled) and upload `index.html`, `styles.css`, and `app.js`.
2. Create a CloudFront distribution with **Origin Access Control (OAC)** pointing to the bucket's S3 REST endpoint, set **Default root object** to `index.html`, and redirect HTTP to HTTPS.
3. Apply the CloudFront-generated bucket policy to the S3 bucket.

### 2. Uploads Bucket & DynamoDB
1. Create a separate private S3 bucket for user photos and configure CORS to allow `PUT` and `GET` from your CloudFront domain:
   ```json
   [
     {
       "AllowedOrigins": ["https://<YOUR_CLOUDFRONT_DOMAIN>"],
       "AllowedMethods": ["PUT", "GET"],
       "AllowedHeaders": ["Content-Type"],
       "ExposeHeaders": ["ETag"],
       "MaxAgeSeconds": 3000
     }
   ]
   ```
2. Create the DynamoDB `Items` table (On-Demand) and add the `reportType-createdAt-index` GSI.

### 3. Cognito & API Gateway
1. Create a **Cognito User Pool** with a **Single-Page Application (SPA)** public app client (no client secret).
2. Enable **Authorization code grant** with `openid`, `email`, and `profile` scopes, and set both **Callback URL** and **Sign-out URL** to `https://<YOUR_CLOUDFRONT_DOMAIN>/`.
3. Create an **API Gateway HTTP API** with routes `GET /items` (public), `POST /items` (JWT-protected), and `PATCH /items/{id}` (JWT-protected), and enable CORS for `GET`, `POST`, `PATCH`, `OPTIONS`.

### 4. Configure `app.js`
Update the `CONFIG` block at the top of `frontend/app.js` (or leave `DEMO_MODE: true` to preview locally without AWS):

```javascript
const CONFIG = {
  DEMO_MODE: false,
  API_BASE_URL: "https://<YOUR_API_ID>.execute-api.<YOUR_REGION>.amazonaws.com",
  COGNITO_DOMAIN: "https://<YOUR_DOMAIN_PREFIX>.auth.<YOUR_REGION>.amazoncognito.com",
  COGNITO_CLIENT_ID: "<YOUR_PUBLIC_APP_CLIENT_ID>",
  REDIRECT_URI: window.location.origin + window.location.pathname,
  MAX_FILE_BYTES: 5 * 1024 * 1024,
};
```

Re-upload `app.js` to your frontend S3 bucket and run a CloudFront invalidation for `/*`.

---

## Security & Cost Highlights

- **Least-Privilege IAM:** `ItemsApiFunction` has zero permissions to call Rekognition or SES; only the private S3-triggered `ImageMatcherFunction` holds those permissions.
- **Private Storage:** Both S3 buckets keep **Block all public access** turned on; frontend files are served via CloudFront OAC and user uploads use short-lived presigned URLs.
- **Ownership Enforcement:** `PATCH /items/{id}` verifies that the caller's Cognito JWT `sub` claim matches the item's `userId` before allowing status updates.
- **Pay-Per-Use & ARM64:** Runs on Graviton2 (ARM64) Lambdas, On-Demand DynamoDB, and HTTP API, staying within or near the AWS Free Tier for dev/portfolio traffic.

---

## Future Improvements

- Add **Amazon EventBridge** + a dedicated `NotifyFunction` to support SMS (SNS) and web push notifications.
- Implement a private claim-verification workflow (secret question/answer between finder and owner).
- Package the full infrastructure as code using **AWS SAM** or **AWS CDK**.