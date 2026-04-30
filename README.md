# uploadExpenses — post business-model expenses from CSV

`uploadExpenses.js` reads a UTF-8 CSV, **enriches** rows using Guesty Open API (category name → `categoryId`, optional vendor name ↔ id), writes an **`_with_ids.csv`** copy next to your input file, prompts for **who is paying whom** (vendor vs PMC, by listing vs by owner), then **POST**s each row to Guesty’s **expenses v2** API using **app session** headers from your headers file.

Each row creates one expense with **fixed** chargeable amount, **percent** revenue/payment share types (see payload in code), and a share layout that depends on the interactive pay mode.

## Prerequisites

- **Node** with dependencies in this folder: `npm install` (`axios`, `csv-parser`).
- **`../headers.js`** (one directory **above** this folder) must export Guesty admin headers including **`Authorization`**. Expense POSTs use those headers.
- A **temporary Open API** client (prompted at startup) is used only to list **categories** and, when the CSV has **`vendorId`** or **`vendorName`** columns, **vendors**. The client is deleted at the end of the run.

## How to run

From **this folder**:

```bash
cd uploadExpenses
npm install
node uploadExpenses.js /path/to/your.csv
```

The CSV path is **required** (no default).

After enrichment, the script writes **`yourfile_with_ids.csv`** next to the input (same rule as replacing the `.csv` suffix with `_with_ids.csv`).

You will then answer **pay configuration** (1–4); see below.

If any row fails on POST, error files are written next to the enriched CSV:

- `upload_expenses_errors_<timestamp>.json`
- `upload_expenses_errors_<timestamp>.log`

Sample layout: **`expenses_template.csv`** (and an example with ids: **`expenses_template_with_ids.csv`**) in this folder.

---

## Pay configuration (interactive)

After Open API enrichment, the script asks **who the owner is paying**:

| Choice | Mode | CSV scope | Vendor fields on POST |
|--------|------|-----------|------------------------|
| **1** (default) | Owner pays **vendor**, **by listing** | Uses **`listingIds`** | `vendorId` + `vendorName` from CSV |
| **2** | Owner pays **PMC**, **by listing** | Uses **`listingIds`** | Prompts for **PMC vendor display name**; `vendorId` null, `isPmcAsVendor: true` |
| **3** | Owner pays **vendor**, **by owner** | Uses **`ownerId`** (listing column ignored for targeting) | CSV `vendorId` / `vendorName` |
| **4** | Owner pays **PMC**, **by owner** | Uses **`ownerId`** | Same PMC prompt as 2 |

For options **2** and **4**, you must type the **PMC vendor display name** exactly as Guesty expects (example from the script: `PMC (Avari - FL)`).

---

## CSV format

### File format

- **UTF-8** CSV, **header** row, comma-separated.
- BOM on first header key is stripped.
- Amounts: `$`, commas, spaces normalized.

### Column aliases (automatic)

| CSV column | Becomes |
|------------|---------|
| `listingId` | `listingIds` (single cell is fine) |
| `recognitionDate` | `expenseDate` |
| `revenueShare` | `expenseShare` (stored on enriched row; POST still uses script defaults for share types) |

### `listingIds` / `ownerId`

- **Listing ids:** comma-separated in one cell; each token trimmed.
- **Owner ids:** column **`ownerId`** — same comma-split rules. Required when you chose mode **3** or **4**.

### Category and vendor enrichment

- **`category`** (name) → **`categoryId`** via Open API category list (case-insensitive name match).
- If the header includes **`vendorId`** or **`vendorName`**, vendors are fetched once; missing **id** can be resolved from **name**, and missing **name** from **id**.

If neither vendor column exists in the header, vendor fetch is skipped (category ids only).

### Required fields (after enrichment + pay mode)

| Field | Notes |
|--------|--------|
| `name` | Non-empty. |
| `categoryId` | From `category` name. |
| `expenseDate` | Or use `recognitionDate` alias. |
| `amount` | Must parse as a number. |
| `listingIds` | At least one id, unless pay mode is **by owner** → then **`ownerId`** required instead. |
| `vendorId` & `vendorName` | Required when pay mode is **vendor** (1 or 3); for **PMC** modes the prompt supplies the display name and ids are cleared in the payload. |

### Columns not used by POST logic

Extra columns from templates (e.g. `shareSplit`, `referenceId`, `attachment`) are **ignored** for building the API body but remain in the enriched CSV.

---

## Behavior summary

1. Prompts for temporary Open API client name/description; creates client and token.
2. Loads CSV, normalizes keys, applies column aliases.
3. Fetches categories (always) and vendors (when header has vendor columns); fills `categoryId` and vendor fields.
4. Writes **`*_with_ids.csv`** beside the input path.
5. **`promptPayConfiguration()`** — you choose 1–4 and optionally PMC name.
6. Each row: **`buildPayload`** → **POST** `…/business-models-v2/expenses-v2` with **admin** `headers`, **500 ms** between rows.
7. Deletes temporary Open API IAM client in `finally`.

---

## Troubleshooting

| Symptom | Likely cause |
|--------|----------------|
| `headers.js must set Authorization` | Missing `Authorization` in `../headers.js`. |
| `missing or invalid: categoryId` | `category` name does not match any Open API category. |
| `missing or invalid: listingIds` / `ownerId` | Wrong pay mode vs columns (e.g. by-owner without `ownerId`). |
| `missing or invalid: vendorId` / `vendorName` | Vendor mode without resolvable vendor fields. |
| `PMC vendor display name is required` | Chose 2 or 4 but left the name blank. |

---

## Safety

- Review **`*_with_ids.csv`** before posting to production.
- If the process is killed mid-run, remove the temporary Open API client in Guesty if automatic delete did not run.
