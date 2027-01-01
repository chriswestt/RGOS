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
  ])
    assert.equal(spends(app, action), false, action)
  assert.equal(reads('gmail', 'GMAIL_FETCH_EMAILS'), true)
  assert.equal(reads('gmail', 'GMAIL_SEND_EMAIL'), false)
})
