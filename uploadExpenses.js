const fs = require('fs')
const path = require('path')
const readline = require('readline')
const readlinePromises = require('readline/promises')
const csv = require('csv-parser')
const axios = require('axios')
const token = ""
const headers = {
  "Content-Type": "application/json",
  Authorization: "Bearer ...",
}

const REQUEST_DELAY_MS = 500
const LIMIT = 100
const CATEGORY_URL = 'https://open-api.guesty.com/v1/accounting-api/categories'
const VENDORS_LIST_URL = 'https://open-api.guesty.com/v1/vendors'
const EXPENSES_API_URL =
  'https://app.guesty.com/api/business-models-v2/expenses-v2'
const IAM_CLIENTS_URL = 'https://app.guesty.com/api/iam-clients/clients'

const delay = ms => new Promise(resolve => setTimeout(resolve, ms))

function normalizeRow(row) {
  const out = {}
  for (const [k, v] of Object.entries(row)) {
    out[k.replace(/^\uFEFF/, '').trim()] = v
  }
  return out
}

function transformExpenseCsvColumns(row) {
  if (Object.prototype.hasOwnProperty.call(row, 'listingId')) {
    row.listingIds = row.listingId
    delete row.listingId
  }
  if (Object.prototype.hasOwnProperty.call(row, 'recognitionDate')) {
    row.expenseDate = row.recognitionDate
    delete row.recognitionDate
  }
  if (Object.prototype.hasOwnProperty.call(row, 'revenueShare')) {
    row.expenseShare = row.revenueShare
    delete row.revenueShare
  }
}

function loadCsvRows(filePath) {
  return new Promise((resolve, reject) => {
    const rows = []
    fs.createReadStream(filePath)
      .pipe(csv())
      .on('data', raw => rows.push(normalizeRow(raw)))
      .on('end', () => resolve(rows))
      .on('error', reject)
  })
}

function escapeCsvField(v) {
  const s = String(v ?? '')
  if (/[",\n\r]/.test(s)) return `"${s.replace(/"/g, '""')}"`
  return s
}

function writeCsvRecords(outPath, rows) {
  if (!rows.length) {
    fs.writeFileSync(outPath, '', 'utf8')
    return
  }
  const keys = Object.keys(rows[0])
  const lines = [keys.map(escapeCsvField).join(',')]
  for (const row of rows) {
    lines.push(keys.map(k => escapeCsvField(row[k])).join(','))
  }
  fs.writeFileSync(outPath, `${lines.join('\n')}\n`, 'utf8')
}

function csvHasVendorColumns(firstRow) {
  if (!firstRow || typeof firstRow !== 'object') return false
  return (
    Object.prototype.hasOwnProperty.call(firstRow, 'vendorId') ||
    Object.prototype.hasOwnProperty.call(firstRow, 'vendorName')
  )
}

async function fetchAllCategories(axiosConfig) {
  let skip = 0
  let total = null
  let allData = []

  while (total === null || allData.length < total) {
    const response = await axios.get(CATEGORY_URL, {
      ...axiosConfig,
      params: { skip, limit: LIMIT },
    })
    total = response.data.total
    allData = allData.concat(response.data.data)
    skip += LIMIT
  }
  return allData
}

async function fetchAllVendors(axiosConfig) {
  let skip = 0
  let total = null
  let allData = []

  while (total === null || allData.length < total) {
    const response = await axios.get(VENDORS_LIST_URL, {
      ...axiosConfig,
      params: { skip, limit: LIMIT },
    })
    total = response.data.count
    allData = allData.concat(response.data.results)
    skip += LIMIT
  }
  return allData
}

/** IAM DELETE URL uses a 24-char hex MongoDB ObjectId (e.g. 69d7f4816c705eaa4e76cf39), not OAuth `clientId`. */
function pickIamMongoId(obj, depth = 0) {
  if (!obj || typeof obj !== 'object' || depth > 4) return null
  const candidates = [obj._id, obj.id]
  for (const c of candidates) {
    if (typeof c === 'string' && /^[a-f0-9]{24}$/i.test(c)) return c
  }
  if (obj.data != null && typeof obj.data === 'object') {
    const nested = pickIamMongoId(obj.data, depth + 1)
    if (nested) return nested
  }
  return null
}

const iamJsonHeaders = {
  accept: 'application/json, text/plain, */*',
  ...headers,
}

async function lookupOpenApiClientMongoId(oauthClientId, clientName) {
  if (!oauthClientId) return null
  const res = await fetch(`${IAM_CLIENTS_URL}?type=OPEN_API`, {
    headers: iamJsonHeaders,
  })
  if (!res.ok) return null
  const body = await res.json()
  const arr = Array.isArray(body)
    ? body
    : body.data ?? body.results ?? body.clients ?? []
  let hit = arr.find(
    c =>
      c &&
      (c.clientId === oauthClientId || c.oauthClientId === oauthClientId)
  )
  if (!hit && clientName) {
    hit = arr.find(
      c => c && String(c.name ?? '').trim() === String(clientName).trim()
    )
  }
  return hit ? pickIamMongoId(hit) : null
}

/**
 * @returns {Promise<{ clientId: string, clientSecret: string, accessToken: string, iamMongoId: string | null }>}
 */
async function getGuestyOpenApiToken(nameInput, descriptionInput) {
  const clientRes = await fetch(`${IAM_CLIENTS_URL}`, {
    method: 'POST',
    headers: { ...headers },
    body: JSON.stringify({
      type: 'OPEN_API',
      name: nameInput,
      description: descriptionInput,
    }),
  })

  if (!clientRes.ok) {
    throw new Error(`Client creation failed: ${await clientRes.text()}`)
  }

  const clientData = await clientRes.json()
  const { clientId, clientSecret } = clientData

  let iamMongoId = pickIamMongoId(clientData)
  if (!iamMongoId) {
    iamMongoId = await lookupOpenApiClientMongoId(
      clientId,
      nameInput
    )
  }

  const basicAuth = Buffer.from(`${clientId}:${clientSecret}`).toString(
    'base64'
  )

  const tokenRes = await fetch('https://open-api.guesty.com/oauth2/token', {
    method: 'POST',
    headers: {
      Authorization: `Basic ${basicAuth}`,
      'Content-Type': 'application/x-www-form-urlencoded',
    },
    body: new URLSearchParams({
      grant_type: 'client_credentials',
      scope: 'open-api',
    }),
  })

  if (!tokenRes.ok) {
    throw new Error(`Token request failed: ${await tokenRes.text()}`)
  }

  const tokenData = await tokenRes.json()
  return {
    clientId: clientData.clientId,
    clientSecret: clientData.clientSecret,
    accessToken: tokenData.access_token,
    iamMongoId,
  }
}

async function deleteOpenApiClient(iamMongoId) {
  if (!iamMongoId) {
    console.error(
      'Skipping IAM client delete: no MongoDB _id (delete Open API client manually in Guesty if needed).'
    )
    return
  }
  const deleteRes = await fetch(`${IAM_CLIENTS_URL}/${iamMongoId}`, {
    method: 'DELETE',
    headers: iamJsonHeaders,
  })
  if (!deleteRes.ok) {
    const text = await deleteRes.text()
    console.error('Failed to delete Open API IAM client:', deleteRes.status, text)
    return
  }
  console.log('Open API IAM client deleted:', iamMongoId)
}

async function enrichRowsWithOpenApi(rows, openApiBearerToken) {
  if (!rows.length) return rows

  const axiosConfig = {
    headers: {
      accept: 'application/json',
      authorization: `Bearer ${openApiBearerToken}`,
    },
  }

  const hasVendorColumns = csvHasVendorColumns(rows[0])

  console.log('Fetching categories (Open API)...')
  const allCategories = await fetchAllCategories(axiosConfig)
  const categoryMap = {}
  allCategories.forEach(item => {
    categoryMap[item.name.toLowerCase().trim()] = item.id
  })

  let vendorNameToId = {}
  let vendorIdToName = {}

  if (hasVendorColumns) {
    console.log('Fetching vendors (Open API)...')
    const allVendors = await fetchAllVendors(axiosConfig)
    allVendors.forEach(v => {
      if (v.fullName) {
        vendorNameToId[v.fullName.toLowerCase().trim()] = v.id
        vendorIdToName[v.id] = v.fullName
      }
    })
  } else {
    console.log(
      'No vendorId or vendorName in CSV — skipping vendor fetch; category IDs only.'
    )
  }

  rows.forEach(row => {
    transformExpenseCsvColumns(row)

    if (hasVendorColumns) {
      if (!Object.prototype.hasOwnProperty.call(row, 'vendorId')) row.vendorId = ''
      if (!Object.prototype.hasOwnProperty.call(row, 'vendorName'))
        row.vendorName = ''
    }

    const categoryName = (row.category || '').toLowerCase().trim()
    row.categoryId = categoryMap[categoryName] || ''

    if (hasVendorColumns) {
      const vendorId = (row.vendorId || '').trim()
      const vendorName = (row.vendorName || '').trim()

      if (vendorName && !vendorId) {
        row.vendorId = vendorNameToId[vendorName.toLowerCase().trim()] || ''
      }

      if (vendorId && !vendorName) {
        row.vendorName = vendorIdToName[vendorId] || ''
      }
    }
  })

  return rows
}

function formatPercent(rowNum, total) {
  if (!total || total <= 0) return '0.0%'
  return `${((rowNum / total) * 100).toFixed(1)}%`
}

function parseAmount(raw) {
  const n = parseFloat(String(raw ?? '').replace(/[$,\s]/g, '').trim())
  return Number.isNaN(n) ? NaN : n
}

function parseListingIds(raw) {
  return String(raw ?? '')
    .split(',')
    .map(s => s.trim())
    .filter(Boolean)
}

function parseOwnerIds(raw) {
  return String(raw ?? '')
    .split(',')
    .map(s => s.trim())
    .filter(Boolean)
}

function question(rl, promptText) {
  return new Promise(resolve => {
    rl.question(promptText, answer => resolve(answer))
  })
}

/**
 * Must close before any other readline on stdin, or input is echoed twice.
 * @returns {Promise<{ clientName: string, clientDescription: string }>}
 */
async function promptOpenApiClientMeta() {
  const rl = readlinePromises.createInterface({
    input: process.stdin,
    output: process.stdout,
  })
  try {
    const clientName = (await rl.question('Enter Open API client name: ')).trim()
    const clientDescription = (
      await rl.question('Enter Open API client description: ')
    ).trim()
    return { clientName, clientDescription }
  } finally {
    await rl.close()
  }
}

/**
 * @returns {Promise<{ payMode: 'vendor' | 'pmc' | 'vendor_by_owner' | 'pmc_by_owner', pmcVendorName: string }>}
 */
async function promptPayConfiguration() {
  const rl = readline.createInterface({
    input: process.stdin,
    output: process.stdout,
  })
  try {
    console.log('\nWho is the owner paying?')
    console.log('  1 — Vendor, by listing (CSV listingIds) (default)')
    console.log('  2 — PMC, by listing (CSV listingIds)')
    console.log('  3 — Vendor, by owner (CSV ownerId; listingIds ignored)')
    console.log('  4 — PMC, by owner (CSV ownerId; listingIds ignored)')
    const raw = (await question(rl, 'Enter 1, 2, 3, or 4 [1]: ')).trim()
    const choice = raw === '' ? '1' : raw

    if (choice === '2' || choice === '4') {
      const pmcVendorName = (
        await question(
          rl,
          'PMC vendor display name (e.g. PMC (Avari - FL)): '
        )
      ).trim()
      if (!pmcVendorName) {
        throw new Error('PMC vendor display name is required.')
      }
      if (choice === '2') return { payMode: 'pmc', pmcVendorName }
      return { payMode: 'pmc_by_owner', pmcVendorName }
    }

    if (choice === '3') {
      return { payMode: 'vendor_by_owner', pmcVendorName: '' }
    }

    if (choice !== '1') {
      throw new Error('Invalid choice. Enter 1, 2, 3, or 4.')
    }

    return { payMode: 'vendor', pmcVendorName: '' }
  } finally {
    rl.close()
  }
}

function buildPayload(row, payConfig) {
  const name = String(row.name ?? '').trim()
  const description = String(row.description ?? '').trim()
  const vendorId = String(row.vendorId ?? '').trim()
  const vendorNameCsv = String(row.vendorName ?? '').trim()
  const categoryId = String(row.categoryId ?? '').trim()
  const expenseDate = String(row.expenseDate ?? '').trim()
  const amount = parseAmount(row.amount)
  const listingIds = parseListingIds(row.listingIds)
  const ownerIds = parseOwnerIds(row.ownerId)

  const byOwner =
    payConfig.payMode === 'vendor_by_owner' ||
    payConfig.payMode === 'pmc_by_owner'

  const missing = []
  if (!name) missing.push('name')
  if (!categoryId) missing.push('categoryId')
  if (!expenseDate) missing.push('expenseDate')
  if (Number.isNaN(amount)) missing.push('amount')
  if (byOwner) {
    if (!ownerIds.length) missing.push('ownerId')
  } else if (!listingIds.length) {
    missing.push('listingIds')
  }

  if (payConfig.payMode === 'vendor' || payConfig.payMode === 'vendor_by_owner') {
    if (!vendorId) missing.push('vendorId')
    if (!vendorNameCsv) missing.push('vendorName')
  }

  if (missing.length) {
    throw new Error(`missing or invalid: ${missing.join(', ')}`)
  }

  const owners = ownerIds.map(ownerId => ({ ownerId }))

  const base = {
    currency: 'USD',
    name,
    description: description || name,
    chargeableAmount: amount,
    chargeableAmountType: 'fixed',
    expenseDate,
    attachments: [],
    revenueShareAmountType: 'percent',
    paymentShareAmountType: 'percent',
    isTaxEnabled: false,
    taxAmount: null,
    taxPayeeTypes: [],
    taxCategoryId: null,
    categoryId,
    ...(byOwner ? { owners } : { listingIds }),
  }

  if (payConfig.payMode === 'pmc') {
    return {
      ...base,
      shareOption: 'owner_pays_to_pmc',
      shares: [
        { type: 'payment', share: 1, businessEntityType: 'OWNER' },
        { type: 'revenue', share: 1, businessEntityType: 'PMC' },
      ],
      isPmcAsVendor: true,
      vendorId: null,
      vendorName: payConfig.pmcVendorName,
    }
  }

  if (payConfig.payMode === 'pmc_by_owner') {
    return {
      ...base,
      shareOption: 'owner_pays_to_pmc',
      shares: [
        { type: 'payment', share: 1, businessEntityType: 'OWNER' },
        { type: 'revenue', share: 1, businessEntityType: 'PMC' },
      ],
      isPmcAsVendor: true,
      vendorId: null,
      vendorName: payConfig.pmcVendorName,
    }
  }

  if (payConfig.payMode === 'vendor_by_owner') {
    return {
      ...base,
      shareOption: 'owner_pays_to_vendor',
      shares: [
        { type: 'payment', share: 1, businessEntityType: 'OWNER' },
        { type: 'revenue', share: 1, businessEntityType: 'VENDOR' },
      ],
      isPmcAsVendor: false,
      vendorId,
      vendorName: vendorNameCsv,
    }
  }

  return {
    ...base,
    shareOption: 'owner_pays_to_vendor',
    shares: [
      { type: 'payment', share: 1, businessEntityType: 'OWNER' },
      { type: 'revenue', share: 1, businessEntityType: 'VENDOR' },
    ],
    isPmcAsVendor: false,
    vendorId,
    vendorName: vendorNameCsv,
  }
}

function formatApiError(err) {
  const status = err.response?.status
  const data = err.response?.data
  let message = err.message || 'Unknown error'
  if (data) {
    if (typeof data === 'string') message = data
    else if (data.message) message = String(data.message)
    else message = JSON.stringify(data)
  }
  return { message, status, raw: data }
}

function cloneForReport(value) {
  if (value === null || value === undefined) return value
  if (typeof value !== 'object') return value
  try {
    return JSON.parse(JSON.stringify(value))
  } catch {
    return String(value)
  }
}

function errorTextForLog(entry) {
  const raw = entry.responseBody
  if (raw && typeof raw === 'object' && raw.error?.message) {
    return String(raw.error.message)
  }
  const m = entry.message
  if (typeof m === 'string' && m.trim().startsWith('{')) {
    try {
      const p = JSON.parse(m)
      if (p?.error?.message) return String(p.error.message)
    } catch {
      /* use raw message */
    }
  }
  return String(m ?? 'Unknown error')
}

function formatAmountForLog(raw) {
  const s = String(raw ?? '').trim()
  if (s === '') return ''
  const n = parseFloat(s.replace(/[$,\s]/g, ''))
  if (!Number.isNaN(n)) return n.toFixed(2)
  return s
}

function buildErrorLogBody(entries) {
  const blocks = entries.map(entry => {
    const row = entry.row ?? {}
    return [
      `Row ${entry.rowNumber}`,
      '',
      `Expense: ${String(row.name ?? '').trim() || '(no name)'}`,
      `Amount: ${formatAmountForLog(row.amount)}`,
      `Date: ${String(row.expenseDate ?? '').trim() || '(no date)'}`,
      `Error: ${errorTextForLog(entry)}`,
    ].join('\n')
  })
  return `❌ Expense Import Errors (${entries.length} total)\n\n${blocks.join(
    '\n\n'
  )}\n`
}

/** @returns {{ jsonPath: string, logPath: string } | null} */
function writeErrorReport(csvPath, entries) {
  if (!entries.length) return null
  const stamp = new Date().toISOString().replace(/[:.]/g, '-')
  const dir = path.dirname(csvPath)
  const jsonPath = path.join(dir, `upload_expenses_errors_${stamp}.json`)
  const logPath = path.join(dir, `upload_expenses_errors_${stamp}.log`)
  const body = {
    generatedAt: new Date().toISOString(),
    csvPath: path.resolve(csvPath),
    errorCount: entries.length,
    errors: entries,
  }
  fs.writeFileSync(jsonPath, `${JSON.stringify(body, null, 2)}\n`, 'utf8')
  fs.writeFileSync(logPath, buildErrorLogBody(entries), 'utf8')
  return { jsonPath, logPath }
}

async function postExpenses(rows, csvPathForReport, payConfig) {
  const total = rows.length
  let success = 0
  let failed = 0
  const errorReportEntries = []

  for (let i = 0; i < total; i++) {
    const row = rows[i]
    const rowNum = i + 1
    const pct = formatPercent(rowNum, total)
    try {
      const payload = buildPayload(row, payConfig)
      await axios.post(EXPENSES_API_URL, payload, { headers })
      success += 1
      console.log(
        `✅ Posted expense "${payload.name}" (${rowNum}/${total}) ${pct} — ${total - rowNum} remaining`
      )
    } catch (err) {
      failed += 1
      const { message, status, raw } = formatApiError(err)
      const label = String(
        row.name ?? row.listingIds ?? row.ownerId ?? rowNum
      ).slice(0, 60)
      console.error(
        `❌ Row ${rowNum}/${total} ${pct} "${label}":`,
        status ?? 'n/a',
        raw || message
      )
      errorReportEntries.push({
        rowNumber: rowNum,
        row: cloneForReport(row),
        message,
        httpStatus: status ?? null,
        responseBody: cloneForReport(raw),
      })
    }

    await delay(REQUEST_DELAY_MS)
  }

  console.log(`\nDone. success=${success} failed=${failed} total=${total}`)

  if (errorReportEntries.length) {
    const written = writeErrorReport(csvPathForReport, errorReportEntries)
    if (written) {
      console.log(`Error report written: ${written.jsonPath}`)
      console.log(`Error log written: ${written.logPath}`)
    }
  }
}

async function main() {
  const inputCsv = process.argv[2]
  if (!inputCsv) {
    console.error('Usage: node uploadExpenses.js <path/to/input.csv>')
    process.exit(1)
  }

  if (!headers.Authorization) {
    console.error('headers.js must set Authorization (see headers.js).')
    process.exit(1)
  }

  if (!fs.existsSync(inputCsv)) {
    console.error(`CSV not found: ${inputCsv}`)
    process.exit(1)
  }

  const outputCsv = inputCsv.replace(/\.csv$/i, '_with_ids.csv')
  let iamMongoIdToDelete = null

  try {
    const { clientName, clientDescription } = await promptOpenApiClientMeta()
    if (!clientName) {
      throw new Error('Open API client name is required.')
    }

    console.log('Creating temporary Open API client and token...')
    const { accessToken, iamMongoId } = await getGuestyOpenApiToken(
      clientName,
      clientDescription || clientName
    )
    iamMongoIdToDelete = iamMongoId
    console.log('Open API client created; using access token for category/vendor lookup.')

    let rows = await loadCsvRows(inputCsv)
    if (!rows.length) {
      throw new Error('CSV is empty')
    }

    rows = await enrichRowsWithOpenApi(rows, accessToken)
    writeCsvRecords(outputCsv, rows)
    console.log('Enriched CSV written:', outputCsv)

    const payConfig = await promptPayConfiguration()
    if (payConfig.payMode === 'pmc') {
      console.log(
        `Pay mode: owner pays PMC (by listing) — vendorName="${payConfig.pmcVendorName}" (vendorId=null, isPmcAsVendor=true)\n`
      )
    } else if (payConfig.payMode === 'pmc_by_owner') {
      console.log(
        `Pay mode: owner pays PMC (by ownerId) — vendorName="${payConfig.pmcVendorName}" (vendorId=null, isPmcAsVendor=true)\n`
      )
    } else if (payConfig.payMode === 'vendor_by_owner') {
      console.log(
        'Pay mode: owner pays vendor (by ownerId; CSV listingIds ignored)\n'
      )
    } else {
      console.log(
        'Pay mode: owner pays vendor (by listing; CSV vendorId / vendorName)\n'
      )
    }

    await postExpenses(rows, outputCsv, payConfig)
  } finally {
    console.log('Revoking temporary Open API client...')
    await deleteOpenApiClient(iamMongoIdToDelete)
  }
}

main().catch(err => {
  console.error('Fatal:', err)
  process.exit(1)
})
