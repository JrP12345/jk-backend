export const PHARMACY_PERMISSION_CATALOG = [
  ["PHARMACY_READ_PRESCRIPTION_FILES", "Read retained prescription file history"], ["PHARMACY_MANAGE_RECORDS", "Review prescription file retention and removal"],
  ["PHARMACY_VIEW_STOCK", "View pharmacy stock"], ["PHARMACY_MANAGE_CATALOG", "Manage pharmacy catalogue"],
  ["PHARMACY_RECEIVE_STOCK", "Receive pharmacy stock"], ["PHARMACY_ADJUST_STOCK", "Adjust pharmacy stock"],
  ["PHARMACY_VIEW_COST", "View pharmacy acquisition costs"], ["PHARMACY_VIEW_RX_QUEUE", "View prescription dispensing queue"],
  ["PHARMACY_DISPENSE_RESTRICTED", "Dispense prescribed medicines"], ["PHARMACY_EXPORT_REGISTER", "Read and export pharmacy registers"],
  ["PHARMACY_MANAGE_SETTINGS", "Manage location pharmacy capability"], ["PHARMACY_SELL", "Make pharmacy counter sales"],
  ["PHARMACY_COLLECT_PAYMENT", "Collect pharmacy payments"], ["PHARMACY_PURCHASE", "Manage pharmacy purchases"],
  ["PHARMACY_RETURN", "Process pharmacy returns"], ["PHARMACY_APPROVE_REFUND", "Approve pharmacy refunds"],
  ["PHARMACY_CLOSE_TILL", "Close pharmacy till"], ["PHARMACY_VIEW_REPORTS", "View pharmacy reports"],
  ["PHARMACY_MOVE_TILL_CASH", "Record pharmacy drawer cash movements"],
  ["PHARMACY_TRANSFER", "Transfer pharmacy stock"],
  ["PHARMACY_MANAGE_CUSTOMERS", "Create pharmacy retail customers"],
  ["PHARMACY_VIEW_SALES", "Read pharmacy sales without selling"],
  ["PHARMACY_VIEW_PURCHASES", "Read pharmacy purchases without purchasing"],
  ["PHARMACY_VIEW_FINANCE", "Read pharmacy dues, returns and settlements"],
  ["PHARMACY_SELL_WHOLESALE", "Create and issue outbound wholesale / B2B pharmacy bills"],
  ["PHARMACY_MANAGE_B2B_PARTIES", "Manage wholesale business customers and B2B party eligibility"],
  ["PHARMACY_VIEW_WHOLESALE", "Read wholesale B2B parties and outbound wholesale records"],
  ["PHARMACY_OVERRIDE_WHOLESALE_PRICE", "Override wholesale unit rates manually on B2B quotes"],
  ["PHARMACY_OVERRIDE_CREDIT_LIMIT", "Authorise commercial credit limit and overdue exceptions"],
  ["PHARMACY_APPROVE_RATE_VARIANCE", "Approve supplier purchase rate variances"],
].map(([code, name]) => ({ code, name, category: "Pharmacy", description: name }));

export const PHARMACY_ACTION_GRANTS = {
  readFiles: ["PHARMACY_READ_PRESCRIPTION_FILES", "MANAGE_MEDICINES"],
  manageRecords: ["PHARMACY_MANAGE_RECORDS", "MANAGE_ORGANIZATION"],
  viewStock: ["PHARMACY_VIEW_STOCK", "MANAGE_MEDICINES"],
  viewCost: ["PHARMACY_VIEW_COST", "MANAGE_MEDICINES"],
  manageCatalog: ["PHARMACY_MANAGE_CATALOG", "MANAGE_MEDICINES"],
  receiveStock: ["PHARMACY_RECEIVE_STOCK", "MANAGE_MEDICINES"],
  adjustStock: ["PHARMACY_ADJUST_STOCK", "MANAGE_MEDICINES"],
  viewRxQueue: ["PHARMACY_VIEW_RX_QUEUE", "MANAGE_MEDICINES"],
  dispense: ["PHARMACY_DISPENSE_RESTRICTED", "MANAGE_MEDICINES"],
  wardSupply: ["PHARMACY_DISPENSE_RESTRICTED", "MANAGE_MEDICINES"],
  externalDispense: ["PHARMACY_DISPENSE_RESTRICTED", "MANAGE_MEDICINES"],
  viewExternalPrescriptions: ["PHARMACY_DISPENSE_RESTRICTED", "MANAGE_MEDICINES"],
  recoverDispense: ["PHARMACY_DISPENSE_RESTRICTED", "MANAGE_MEDICINES"],
  readRegister: ["PHARMACY_EXPORT_REGISTER", "MANAGE_MEDICINES"],
  exportRegister: ["PHARMACY_EXPORT_REGISTER", "MANAGE_MEDICINES"],
  readMovements: ["PHARMACY_VIEW_REPORTS", "PHARMACY_ADJUST_STOCK", "PHARMACY_RECEIVE_STOCK", "MANAGE_MEDICINES"],
  manageSettings: ["PHARMACY_MANAGE_SETTINGS", "MANAGE_ORGANIZATION"],
  viewPurchases: ["PHARMACY_VIEW_PURCHASES", "PHARMACY_PURCHASE", "MANAGE_ORGANIZATION"],
  managePurchases: ["PHARMACY_PURCHASE", "MANAGE_ORGANIZATION"],
  viewSales: ["PHARMACY_VIEW_SALES", "PHARMACY_SELL", "PHARMACY_COLLECT_PAYMENT", "MANAGE_ORGANIZATION"],
  manageCustomers: ["PHARMACY_MANAGE_CUSTOMERS", "MANAGE_ORGANIZATION"],
  sell: ["PHARMACY_SELL", "MANAGE_ORGANIZATION"],
  collect: ["PHARMACY_COLLECT_PAYMENT", "MANAGE_ORGANIZATION"],
  processReturn: ["PHARMACY_RETURN", "MANAGE_ORGANIZATION"],
  approveReturn: ["PHARMACY_APPROVE_REFUND", "MANAGE_ORGANIZATION"],
  viewReturns: ["PHARMACY_VIEW_FINANCE", "PHARMACY_RETURN", "PHARMACY_APPROVE_REFUND", "MANAGE_ORGANIZATION"],
  settle: ["PHARMACY_APPROVE_REFUND", "MANAGE_ORGANIZATION"],
  viewSettlements: ["PHARMACY_VIEW_FINANCE", "PHARMACY_APPROVE_REFUND", "PHARMACY_PURCHASE", "MANAGE_ORGANIZATION"],
  openingBalances: ["PHARMACY_MANAGE_SETTINGS", "MANAGE_ORGANIZATION"],
  viewTill: ["PHARMACY_CLOSE_TILL", "PHARMACY_MOVE_TILL_CASH", "PHARMACY_COLLECT_PAYMENT", "PHARMACY_APPROVE_REFUND", "PHARMACY_VIEW_REPORTS", "MANAGE_ORGANIZATION"],
  openTill: ["PHARMACY_CLOSE_TILL", "PHARMACY_COLLECT_PAYMENT", "PHARMACY_APPROVE_REFUND", "MANAGE_ORGANIZATION"],
  closeTill: ["PHARMACY_CLOSE_TILL", "MANAGE_ORGANIZATION"],
  moveTillCash: ["PHARMACY_MOVE_TILL_CASH", "PHARMACY_APPROVE_REFUND", "MANAGE_ORGANIZATION"],
  viewReports: ["PHARMACY_VIEW_REPORTS", "MANAGE_ORGANIZATION"],
  transferStock: ["PHARMACY_TRANSFER", "MANAGE_ORGANIZATION"],
  viewWholesale: ["PHARMACY_VIEW_WHOLESALE", "PHARMACY_SELL_WHOLESALE", "MANAGE_ORGANIZATION"],
  sellWholesale: ["PHARMACY_SELL_WHOLESALE", "MANAGE_ORGANIZATION"],
  manageWholesaleParties: ["PHARMACY_MANAGE_B2B_PARTIES", "PHARMACY_PURCHASE", "MANAGE_ORGANIZATION"],
  overrideWholesalePrice: ["PHARMACY_OVERRIDE_WHOLESALE_PRICE", "PHARMACY_MANAGE_SETTINGS", "MANAGE_ORGANIZATION"],
  overrideCreditPolicy: ["PHARMACY_OVERRIDE_CREDIT_LIMIT", "MANAGE_ORGANIZATION"],
  approvePurchaseVariance: ["PHARMACY_APPROVE_RATE_VARIANCE", "MANAGE_ORGANIZATION"],
} as const;
export type PharmacyAction = keyof typeof PHARMACY_ACTION_GRANTS;
export const PHARMACY_NEW_ACTIVITY = new Set<PharmacyAction>(["manageCatalog", "manageCustomers", "manageWholesaleParties", "receiveStock", "adjustStock", "viewRxQueue", "dispense", "wardSupply", "externalDispense", "managePurchases", "sell", "sellWholesale", "collect", "openingBalances"]);
export const PHARMACY_RETAIL_ACTIONS = new Set<PharmacyAction>(["sell", "manageCustomers", "viewRxQueue", "dispense", "wardSupply", "externalDispense"]);
export const PHARMACY_TRACKED_ACTIONS = new Set<PharmacyAction>(["receiveStock", "adjustStock", "transferStock", "viewRxQueue", "dispense", "wardSupply"]);
export function pharmacyAllows(permissions: ReadonlySet<string>, action: PharmacyAction, root = false) {
  return root || PHARMACY_ACTION_GRANTS[action].some(code => permissions.has(code));
}

// Explicit custom-role templates only. Reading these never seeds or overwrites Role records.
export const PHARMACY_ROLE_PRESETS = [
  { name: "pharmacy_owner", label: "Pharmacy owner", permissions: PHARMACY_PERMISSION_CATALOG.map(permission => permission.code) },
  { name: "pharmacy_pharmacist", label: "Dispensing pharmacist", permissions: ["PHARMACY_VIEW_STOCK", "PHARMACY_READ_PRESCRIPTION_FILES", "PHARMACY_VIEW_RX_QUEUE", "PHARMACY_DISPENSE_RESTRICTED", "PHARMACY_EXPORT_REGISTER", "PHARMACY_VIEW_SALES", "PHARMACY_SELL", "PHARMACY_COLLECT_PAYMENT", "PHARMACY_MANAGE_CUSTOMERS", "PHARMACY_RETURN"] },
  { name: "pharmacy_stock_manager", label: "Pharmacy stock manager", permissions: ["PHARMACY_VIEW_STOCK", "PHARMACY_MANAGE_CATALOG", "PHARMACY_RECEIVE_STOCK", "PHARMACY_ADJUST_STOCK", "PHARMACY_VIEW_COST", "PHARMACY_VIEW_PURCHASES", "PHARMACY_PURCHASE", "PHARMACY_APPROVE_RATE_VARIANCE", "PHARMACY_VIEW_FINANCE", "PHARMACY_RETURN", "PHARMACY_TRANSFER", "PHARMACY_VIEW_REPORTS"] },
  { name: "pharmacy_cashier", label: "Pharmacy cashier", permissions: ["PHARMACY_VIEW_STOCK", "PHARMACY_VIEW_SALES", "PHARMACY_SELL", "PHARMACY_COLLECT_PAYMENT", "PHARMACY_MANAGE_CUSTOMERS", "PHARMACY_CLOSE_TILL", "PHARMACY_MOVE_TILL_CASH"] },
  { name: "pharmacy_counter_sales", label: "Counter sales only", permissions: ["PHARMACY_SELL", "PHARMACY_COLLECT_PAYMENT", "PHARMACY_CLOSE_TILL"] },
  { name: "pharmacy_wholesale_operator", label: "Wholesale B2B operator", permissions: ["PHARMACY_VIEW_STOCK", "PHARMACY_VIEW_WHOLESALE", "PHARMACY_MANAGE_B2B_PARTIES", "PHARMACY_SELL_WHOLESALE", "PHARMACY_VIEW_SALES", "PHARMACY_COLLECT_PAYMENT", "PHARMACY_VIEW_FINANCE", "PHARMACY_RETURN", "PHARMACY_VIEW_REPORTS"] },
].map(preset => ({ ...preset, description: `${preset.label}; location grants and professional evidence are checked separately`, permissions: ["VIEW_LOCATIONS", ...preset.permissions] }));
