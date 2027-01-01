import test from 'node:test'
import assert from 'node:assert/strict'
import { reads, spends } from './app-spend.mjs'

test('spending that is not ad spend is recognized', () => {
  for (const [app, action] of [
    ['stripe', 'STRIPE_CREATE_CUSTOMER'],
    ['stripe_mcp', 'STRIPE_MCP_CREATE_REFUND'],
    ['paypal', 'PAYPAL_CREATE_PAYOUT'],
    ['wise', 'WISE_CREATE_TRANSFER'],
    ['mercury_mcp', 'MERCURY_MCP_UPDATE_RECIPIENT'],
    ['brex', 'BREX_CREATE_CARD'],
    ['ramp', 'RAMP_SUSPEND_CARD'],
    ['coinbase', 'COINBASE_SELL_CURRENCY'],
    ['whop', 'WHOP_CREATE_PRODUCT'],
    ['shopify', 'SHOPIFY_CREATE_REFUND'],
    ['quickbooks', 'QUICKBOOKS_PAY_BILL'],
    ['slack', 'SLACK_PURCHASE_ADDON'],
    ['square', 'SQUARE_CHARGE_CARD'],
    ['gumroad', 'GUMROAD_CHECKOUT'],
    ['gumroad', 'GUMROAD_CHECK_OUT_CART'],
    ['bank', 'BANK_TRANSFER_FUNDS'],
    ['twilio', 'TWILIO_BUY_PHONE_NUMBER'],
    ['twilio', 'TWILIO_CREATE_INCOMING_PHONE_NUMBER'],
    ['godaddy_mcp', 'GODADDY_MCP_REGISTER_DOMAIN'],
    ['stripe', 'STRIPE_GET_OR_CREATE_CUSTOMER'],
    // Found by review: each of these moved money with no tap.
    ['square', 'SQUARE_CREATE_PAYMENT'],
    ['alpaca', 'ALPACA_PLACE_ORDER'],
    ['razorpay', 'RAZORPAY_CREATE_TRANSFER'],
    ['paystack', 'PAYSTACK_INITIATE_TRANSFER'],
    ['flutterwave', 'FLUTTERWAVE_CREATE_TRANSFER'],
    ['mollie', 'MOLLIE_CREATE_PAYMENT'],
    ['gocardless', 'GOCARDLESS_CREATE_PAYMENT'],
    ['xero', 'XERO_CREATE_PAYMENT'],
    ['quickbooks', 'QUICKBOOKS_CREATE_BILL_PAYMENT'],
    ['square', 'SQUARE_CREATE_SUBSCRIPTION'],
    ['recurly', 'RECURLY_CREATE_SUBSCRIPTION'],
    ['github', 'GITHUB_UPDATE_SUBSCRIPTION'],
    ['heygen', 'HEYGEN_UPGRADE_PLAN'],
    ['printful', 'PRINTFUL_CREATE_ORDER'],
    ['printful', 'PRINTFUL_CONFIRM_ORDER'],
    ['printify', 'PRINTIFY_SEND_ORDER_TO_PRODUCTION'],
    ['lob', 'LOB_CREATE_CHECK'],
    ['lob', 'LOB_CREATE_POSTCARD'],
    ['gift_up', 'GIFT_UP_CREATE_ORDER'],
    ['shopify', 'SHOPIFY_CREATE_GIFT_CARD'],
    ['telnyx', 'TELNYX_CREATE_NUMBER_ORDER'],
    ['retellai', 'RETELLAI_CREATE_PHONE_NUMBER'],
    ['vapi', 'VAPI_CREATE_PHONE_NUMBER'],
    ['twilio', 'TWILIO_INCOMING_PHONE_NUMBERS_CREATE'],
    ['amazon_connect', 'AMAZON_CONNECT_CLAIM_PHONE_NUMBER'],
    ['cloudflare', 'CLOUDFLARE_CREATE_DOMAIN_REGISTRATION'],
    ['shopify', 'SHOPIFY_GRAPH_QL_QUERY'],
    ['stripe', 'STRIPE_RAW_REQUEST'],
    ['Stripe', 'STRIPE_CREATE_REFUND'],
    ['stripe-mcp', 'STRIPE_MCP_CREATE_REFUND'],
  ])
    assert.equal(spends(app, action), true, action)
})

test('reads, ads and ordinary actions are not spending', () => {
  for (const [app, action] of [
    ['stripe', 'STRIPE_LIST_REFUNDS'],
    ['stripe', 'STRIPE_RETRIEVE_BALANCE'],
    ['stripe', 'STRIPE_CUSTOMERS_LIST'],
    ['paypal', 'PAYPAL_GET_PAYOUT'],
    ['metaads', 'METAADS_CREATE_CAMPAIGN'],
    ['googleads', 'GOOGLEADS_PURCHASE_KEYWORDS'],
    ['tiktok_ads', 'TIKTOK_ADS_CREATE_AD'],
    ['whop_ads', 'WHOP_ADS_CHARGE'],
    ['whop', 'WHOP_CREATE_AD_CAMPAIGN'],
    ['youtube', 'YOUTUBE_SUBSCRIBE_TO_CHANNEL'],
    ['googlesheets', 'GOOGLESHEETS_SORT_ORDER_BY'],
    ['googledrive', 'GOOGLEDRIVE_TRANSFER_OWNERSHIP'],
    ['gmail', 'GMAIL_SEND_EMAIL'],
    ['googlecalendar', 'GOOGLECALENDAR_CREATE_EVENT'],
    ['twilio', 'TWILIO_SEARCH_AVAILABLE_PHONE_NUMBERS'],
    ['slack', 'SLACK_SEND_MESSAGE'],
    // Looking in a money app is free.
    ['stripe', 'STRIPE_SHOW_BALANCE'],
    ['stripe', 'STRIPE_CUSTOMERS_SEARCH'],
    ['stripe', 'STRIPE_DOWNLOAD_INVOICE_PDF'],
    ['stripe', 'STRIPE_GET_REFUND'],
    ['paypal', 'PAYPAL_SHOW_ORDER_DETAILS'],
    ['paypal', 'PAYPAL_CHECK_BALANCE'],
    ['wise', 'WISE_BALANCES_GET_FOR_PROFILE'],
    ['meta_ads', 'META_ADS_CREATE_PAYMENT'],
    ['linkedin_ads', 'LINKEDIN_ADS_CREATE_CAMPAIGN'],
    ['hubspot', 'HUBSPOT_CREATE_CONTACT'],
    ['notion', 'NOTION_CREATE_PAGE'],
    ['discord', 'DISCORD_SEND_MESSAGE'],
    ['googlesheets', 'GOOGLESHEETS_BATCH_UPDATE'],
    ['calendly', 'CALENDLY_CREATE_EVENT_TYPE'],
  ])
    assert.equal(spends(app, action), false, action)
  // With approvals switched on, everything that changes something waits: these are not looks.
  for (const [app, action] of [
    ['googlesheets', 'GOOGLESHEETS_FIND_REPLACE'],
    ['googledocs', 'GOOGLEDOCS_SEARCH_AND_REPLACE'],
    ['x', 'X_FIND_OR_INSERT_ROW'],
    ['x', 'X_GET_UPLOAD_AND_PUBLISH'],
    ['gumroad', 'GUMROAD_CHECK_OUT_CART'],
  ])
    assert.equal(reads(app, action), false, action)
  assert.equal(reads('gmail', 'GMAIL_FETCH_EMAILS'), true)
  assert.equal(reads('gmail', 'GMAIL_SEND_EMAIL'), false)
})
