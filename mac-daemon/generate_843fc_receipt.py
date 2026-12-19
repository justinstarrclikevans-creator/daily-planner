#!/usr/bin/env python3
"""
843FC 501(c)(3) Donation Tax Receipt — 1-page PDF (reportlab).

Matches the layout of 843FC_Donation_Receipt_Sandy_OKeefe_Dec2026.pdf:
  header (OFFICIAL 501(C)(3) ACKNOWLEDGMENT / Donation Tax Receipt + Date Issued / Receipt No.),
  thank-you letter, Contribution Summary table, IRS Tax-Deductibility Disclosure, signature block, footer.

CLI:
  python3 generate_843fc_receipt.py --name "Sandy O'Keefe" --amount "250.00" \
      --date "December 18, 2026" --receipt-no "843FC-2026-1218-01" --out "/path/to/out.pdf"
Optional: --issued "December 18, 2026" --type "Charitable Monetary Contribution" --logo /path/logo.png

843FC copy rule: never use sponsor / sponsorship / backline wording — "community support" / "player scholarships".
"""
import argparse
import os
import re
import sys
from datetime import date

from reportlab.lib import colors
from reportlab.lib.enums import TA_RIGHT
from reportlab.lib.pagesizes import letter
from reportlab.lib.styles import ParagraphStyle
from reportlab.lib.units import inch
from reportlab.platypus import (
    Image,
    KeepTogether,
    Paragraph,
    SimpleDocTemplate,
    Spacer,
    Table,
    TableStyle,
)
from xml.sax.saxutils import escape

ORG_NAME = "843FC"
ORG_EIN = "39-2267597"
ORG_ADDRESS = "1246 Redeemer Dr, Hanahan, SC 29410"
ORG_SITE = "843FC.org"
ORG_PHONE = "843-480-2561"
ORG_EMAIL = "justin@843fc.org"
SIGNER = "Justin Evans"
SIGNER_TITLE = "Executive Director, 843FC"
DEFAULT_LOGO = os.path.expanduser(
    "~/Library/Mobile Documents/com~apple~CloudDocs/Design elements /843 logo.png"
)

PINK = colors.HexColor("#E6007E")
INK = colors.HexColor("#111111")
MUTED = colors.HexColor("#555555")
RULE = colors.HexColor("#DDDDDD")
PANEL = colors.HexColor("#F7F7F7")

BANNED_RE = re.compile(r"\b(sponsor|sponsors|sponsored|sponsorship|sponsorships|backline)\b", re.I)


def money(amount: str) -> str:
    cleaned = re.sub(r"[^0-9.]", "", str(amount or ""))
    if not cleaned:
        raise ValueError(f"Invalid amount: {amount!r}")
    return f"${float(cleaned):,.2f}"


def styles():
    base = dict(fontName="Helvetica", fontSize=10.5, leading=15, textColor=INK)
    return {
        "eyebrow": ParagraphStyle("eyebrow", fontName="Helvetica-Bold", fontSize=9.5, leading=12, textColor=PINK),
        "title": ParagraphStyle("title", fontName="Helvetica-Bold", fontSize=18, leading=22, textColor=INK),
        "meta": ParagraphStyle("meta", fontName="Helvetica", fontSize=9, leading=13, textColor=INK, alignment=TA_RIGHT),
        "body": ParagraphStyle("body", **base),
        "panelHead": ParagraphStyle("panelHead", fontName="Helvetica-Bold", fontSize=9, leading=12, textColor=INK),
        "label": ParagraphStyle("label", fontName="Helvetica", fontSize=9.5, leading=13, textColor=MUTED),
        "value": ParagraphStyle("value", fontName="Helvetica", fontSize=9.5, leading=13, textColor=INK),
        "valueBig": ParagraphStyle("valueBig", fontName="Helvetica-Bold", fontSize=12, leading=15, textColor=INK),
        "disclosure": ParagraphStyle("disclosure", fontName="Helvetica", fontSize=9, leading=13, textColor=INK),
        "sigName": ParagraphStyle("sigName", fontName="Helvetica-Bold", fontSize=10.5, leading=14, textColor=INK),
        "sigMeta": ParagraphStyle("sigMeta", fontName="Helvetica", fontSize=9, leading=12.5, textColor=MUTED),
        "footer": ParagraphStyle("footer", fontName="Helvetica", fontSize=8.5, leading=11, textColor=MUTED, alignment=1),
    }


def build_receipt(*, name, amount, contribution_date, receipt_no, out, issued=None, contribution_type=None, logo=None):
    amt = money(amount)
    issued = issued or date.today().strftime("%B %-d, %Y")
    contribution_type = contribution_type or "Charitable Monetary Contribution"
    s = styles()
    e = lambda v: escape(str(v))  # noqa: E731

    letter_text = (
        f"Thank you for your generous contribution of <b>{amt}</b> to <b>{ORG_NAME}</b>. Your gift directly removes "
        "financial barriers for Lowcountry youth athletes—providing access to competitive club soccer, gear, player "
        "scholarships, and year-round mentorship that equips young people to thrive on and off the pitch."
    )
    disclosure = (
        f"<b>IRS Tax-Deductibility Disclosure:</b> {ORG_NAME} is recognized by the Internal Revenue Service as a "
        "tax-exempt public charity under Section 501(c)(3) of the Internal Revenue Code "
        f"(<b>Federal Tax ID / EIN: {ORG_EIN}</b>). <b>No goods or services were provided in exchange for this "
        f"contribution.</b> Therefore, the full amount of your <b>{amt}</b> gift is tax-deductible to the extent allowed "
        "by law. Please retain this written acknowledgment for your tax records."
    )
    closing = (
        "On behalf of our players, mentors, and families across the Lowcountry, thank you for your community support "
        "and for investing in our youth and their future."
    )
    for txt in (letter_text, disclosure, closing):
        if BANNED_RE.search(txt):
            raise ValueError("Receipt copy contains a banned 843FC term.")

    story = []
    logo_path = logo if logo is not None else DEFAULT_LOGO
    if logo_path and os.path.isfile(logo_path):
        try:
            img = Image(logo_path, width=1.05 * inch, height=1.05 * inch, kind="proportional")
            img.hAlign = "CENTER"
            story += [img, Spacer(1, 14)]
        except Exception:  # unreadable / evicted iCloud file — receipt is still valid without the logo
            pass

    header = Table(
        [
            [
                [Paragraph("OFFICIAL 501(C)(3) ACKNOWLEDGMENT", s["eyebrow"]), Spacer(1, 4), Paragraph("Donation Tax Receipt", s["title"])],
                Paragraph(f"<b>Date Issued:</b> {e(issued)}<br/><b>Receipt No.:</b> {e(receipt_no)}", s["meta"]),
            ]
        ],
        colWidths=[4.2 * inch, 2.6 * inch],
    )
    header.setStyle(
        TableStyle(
            [
                ("VALIGN", (0, 0), (-1, -1), "BOTTOM"),
                ("LEFTPADDING", (0, 0), (-1, -1), 0),
                ("RIGHTPADDING", (0, 0), (-1, -1), 0),
                ("BOTTOMPADDING", (0, 0), (-1, -1), 8),
                ("LINEBELOW", (0, 0), (-1, 0), 1.4, INK),
            ]
        )
    )
    story += [header, Spacer(1, 16)]
    story += [Paragraph(f"Dear {e(name)},", s["body"]), Spacer(1, 8), Paragraph(letter_text, s["body"]), Spacer(1, 14)]

    rows = [
        ("Donor Name", Paragraph(e(name), s["value"])),
        ("Contribution Amount", Paragraph(f"{amt} USD", s["valueBig"])),
        ("Contribution Date", Paragraph(e(contribution_date), s["value"])),
        ("Contribution Type", Paragraph(e(contribution_type), s["value"])),
        ("Recipient Organization", Paragraph(f"{ORG_NAME} (IRC Section 501(c)(3) Public Charity)", s["value"])),
        ("Federal Tax ID (EIN)", Paragraph(f"<b>{ORG_EIN}</b>", s["value"])),
        ("Organization Address", Paragraph(ORG_ADDRESS, s["value"])),
    ]
    data = [[Paragraph("CONTRIBUTION SUMMARY", s["panelHead"]), ""]] + [[Paragraph(k, s["label"]), v] for k, v in rows]
    summary = Table(data, colWidths=[2.25 * inch, 4.55 * inch])
    style = [
        ("SPAN", (0, 0), (-1, 0)),
        ("BACKGROUND", (0, 0), (-1, -1), PANEL),
        ("LINEBEFORE", (0, 0), (0, -1), 3, PINK),
        ("VALIGN", (0, 0), (-1, -1), "MIDDLE"),
        ("LEFTPADDING", (0, 0), (-1, -1), 14),
        ("TOPPADDING", (0, 0), (-1, -1), 6),
        ("BOTTOMPADDING", (0, 0), (-1, -1), 6),
        ("TOPPADDING", (0, 0), (-1, 0), 12),
        ("BOTTOMPADDING", (0, -1), (-1, -1), 12),
    ]
    for i in range(1, len(data) - 1):
        style.append(("LINEBELOW", (0, i), (-1, i), 0.5, RULE))
    summary.setStyle(TableStyle(style))
    story += [summary, Spacer(1, 14)]

    disc = Table([[Paragraph(disclosure, s["disclosure"])]], colWidths=[6.8 * inch])
    disc.setStyle(
        TableStyle(
            [
                ("BOX", (0, 0), (-1, -1), 0.75, RULE),
                ("LEFTPADDING", (0, 0), (-1, -1), 12),
                ("RIGHTPADDING", (0, 0), (-1, -1), 12),
                ("TOPPADDING", (0, 0), (-1, -1), 10),
                ("BOTTOMPADDING", (0, 0), (-1, -1), 10),
            ]
        )
    )
    story += [disc, Spacer(1, 16), Paragraph(closing, s["body"]), Spacer(1, 12), Paragraph("With gratitude,", s["body"]), Spacer(1, 16)]
    story.append(
        KeepTogether(
            [
                Paragraph(SIGNER, s["sigName"]),
                Paragraph(SIGNER_TITLE, s["sigMeta"]),
                Paragraph(ORG_ADDRESS, s["sigMeta"]),
            ]
        )
    )

    def footer(canvas, doc):
        canvas.saveState()
        canvas.setStrokeColor(RULE)
        canvas.setLineWidth(0.5)
        canvas.line(doc.leftMargin, 0.72 * inch, doc.leftMargin + doc.width, 0.72 * inch)
        canvas.setFont("Helvetica", 8.5)
        canvas.setFillColor(MUTED)
        canvas.drawCentredString(
            doc.leftMargin + doc.width / 2,
            0.52 * inch,
            f"Tax Exempt Tax ID: {ORG_EIN} | {ORG_SITE} | {ORG_PHONE} | {ORG_EMAIL}",
        )
        canvas.restoreState()

    os.makedirs(os.path.dirname(os.path.abspath(out)) or ".", exist_ok=True)
    doc = SimpleDocTemplate(
        out,
        pagesize=letter,
        leftMargin=0.85 * inch,
        rightMargin=0.85 * inch,
        topMargin=0.55 * inch,
        bottomMargin=0.95 * inch,
        title=f"{ORG_NAME} Donation Tax Receipt {receipt_no}",
        author=ORG_NAME,
        subject=f"501(c)(3) acknowledgment for {name}",
    )
    doc.build(story, onFirstPage=footer, onLaterPages=footer)
    return out


def main(argv=None):
    ap = argparse.ArgumentParser(description="Generate an 843FC 501(c)(3) donation tax receipt PDF.")
    ap.add_argument("--name", required=True, help="Donor name")
    ap.add_argument("--amount", required=True, help='Amount, e.g. "250.00"')
    ap.add_argument("--date", required=True, help='Contribution date, e.g. "December 18, 2026"')
    ap.add_argument("--receipt-no", required=True, help='Receipt number, e.g. "843FC-2026-1218-01"')
    ap.add_argument("--out", required=True, help="Output PDF path")
    ap.add_argument("--issued", default=None, help="Date issued (default: today)")
    ap.add_argument("--type", dest="contribution_type", default=None, help="Contribution type")
    ap.add_argument("--logo", default=None, help="Logo image path ('' to omit)")
    args = ap.parse_args(argv)
    try:
        path = build_receipt(
            name=args.name.strip(),
            amount=args.amount,
            contribution_date=args.date.strip(),
            receipt_no=args.receipt_no.strip(),
            out=args.out,
            issued=args.issued,
            contribution_type=args.contribution_type,
            logo=args.logo,
        )
    except Exception as exc:  # noqa: BLE001
        print(f"ERROR: {exc}", file=sys.stderr)
        return 1
    print(path)
    return 0


if __name__ == "__main__":
    sys.exit(main())
