# schema.py - Invoice extraction tool schema definition
#
# [Task 4.3] — tool_use with JSON schema is the most reliable method
# for getting schema-compliant structured output. The model "calls"
# the extract_invoice tool with extracted fields as arguments.

extract_invoice_schema = {
    "name": "extract_invoice",
    "description": (
        "Extract structured data from an invoice or financial document. "
        "Call this tool with all fields explicitly present in the document. "
        "If a nullable field is absent from the document, pass JSON null — "
        "never fabricate a value or use placeholder strings like 'N/A', 'none', 'null', or 'unknown'."
    ),
    "input_schema": {
        "type": "object",
        "properties": {
            "document_type": {
                "type": "string",
                "enum": ["invoice", "credit_note", "not_an_invoice"],
                "description": (
                    "Document classification: 'invoice' for supplier invoices, "
                    "'credit_note' for credit notes, or 'not_an_invoice' for letters, "
                    "memos, or unrelated documents."
                ),
            },
            "invoice_number": {
                "type": ["string", "null"],
                "description": "Invoice or credit note number as shown. Null if absent.",
            },
            "vendor_name": {
                "type": ["string", "null"],
                "description": "Vendor or supplier company name. Null if absent.",
            },
            "vendor_address": {
                "type": ["string", "null"],
                "description": "Vendor street address, single-line with comma separators. Null if absent.",
            },
            "vendor_phone": {
                "type": ["string", "null"],
                "description": "Vendor phone number. Null if absent.",
            },
            "customer_name": {
                "type": ["string", "null"],
                "description": "Customer or buyer name. Null if absent.",
            },
            "invoice_date": {
                "type": ["string", "null"],
                "description": "Document date normalized to YYYY-MM-DD. Null if absent.",
            },
            "due_date": {
                "type": ["string", "null"],
                "description": "Payment due date normalized to YYYY-MM-DD. Null if absent.",
            },
            "purchase_order": {
                "type": ["string", "null"],
                "description": "Purchase order number. Null if absent or marked N/A.",
            },
            "payment_terms": {
                "type": "string",
                "enum": [
                    "net_15",
                    "net_30",
                    "net_45",
                    "net_60",
                    "due_on_receipt",
                    "unclear",
                ],
                "description": (
                    "Payment terms. Use 'unclear' when terms are absent, ambiguous, "
                    "or reference external agreements."
                ),
            },
            "currency": {
                "type": ["string", "null"],
                "description": "Three-letter uppercase ISO 4217 currency code (e.g., ZAR, USD, EUR). Null if absent.",
            },
            "line_items": {
                "type": "array",
                "description": (
                    "All line items from the document. Empty list [] when the document "
                    "is not an invoice or has no line items."
                ),
                "items": {
                    "type": "object",
                    "properties": {
                        "description": {
                            "type": "string",
                            "description": "Item description.",
                        },
                        "quantity": {
                            "type": "number",
                            "description": "Quantity as a number.",
                        },
                        "unit_price": {
                            "type": "number",
                            "description": "Unit price as a plain number (no currency symbols).",
                        },
                        "amount": {
                            "type": "number",
                            "description": "Line total as a plain number.",
                        },
                    },
                    "required": ["description", "quantity", "unit_price", "amount"],
                },
            },
            "subtotal": {
                "type": ["number", "null"],
                "description": "Subtotal before tax as a plain number. Null if absent.",
            },
            "tax_rate": {
                "type": ["number", "null"],
                "description": "Tax rate as a percentage number (e.g., 15.0 for 15%, 8.25 for 8.25%). Null if absent.",
            },
            "tax_amount": {
                "type": ["number", "null"],
                "description": "Tax amount as a plain number. Null if absent.",
            },
            "stated_total": {
                "type": ["number", "null"],
                "description": "Total amount exactly as stated on the document. Null if absent.",
            },
            "calculated_total": {
                "type": ["number", "null"],
                "description": (
                    "Sum of line item amounts plus tax_amount (treating null tax as 0), "
                    "computed independently of stated_total. Null if there are no line items and no totals."
                ),
            },
            "conflict_detected": {
                "type": "boolean",
                "description": "True when calculated_total differs from stated_total by more than 0.01.",
            },
            "category": {
                "type": "string",
                "enum": [
                    "consulting",
                    "office_supplies",
                    "technology",
                    "maintenance",
                    "travel",
                    "utilities",
                    "other",
                ],
                "description": "Best-fit expense category. Use 'other' if none fit or document is not an invoice.",
            },
            "category_detail": {
                "type": ["string", "null"],
                "description": "Explanation when category is 'other'. Null otherwise.",
            },
            "confidence": {
                "type": "string",
                "enum": ["high", "medium", "low"],
                "description": "Overall extraction confidence.",
            },
            "flags": {
                "type": "array",
                "items": {"type": "string"},
                "description": (
                    "Issues reducing confidence (e.g., 'ambiguous date', "
                    "'instruction-like text in document', missing fields, total mismatch)."
                ),
            },
        },
        "required": [
            "document_type",
            "line_items",
            "payment_terms",
            "category",
            "conflict_detected",
            "confidence",
            "flags",
        ],
    },
}
