#!/usr/bin/env python3
"""
generate-docs.py — generates synthetic vendor contract documents.

Produces realistic-looking but entirely fictional contract text.
Never uses real company names, real people, or real legal content.
Output is used only for demo runs — never committed to the repo.

Usage:
  python3 generate-docs.py --count 5 --format json
  python3 generate-docs.py --count 10 --format lambda-payload
"""
import argparse
import json
import random
import string
from typing import Any

# Synthetic company names — entirely fictional
VENDOR_NAMES = [
    'Acme Systems Ltd', 'Pinnacle Solutions Inc', 'Vertex Technologies',
    'Meridian Corp', 'Apex Digital Services', 'Summit Consulting Group',
    'Cascade Data Ltd', 'Horizon Platforms Inc', 'Zenith Software Co',
    'Radius Analytics Ltd',
]

CLAUSES = [
    'liability limitation clause: total liability shall not exceed the annual contract value',
    'indemnification clause: vendor shall indemnify client against third-party claims',
    'data protection clause: vendor shall process personal data in accordance with applicable law',
    'termination clause: either party may terminate with 30 days written notice',
    'intellectual property clause: all work product shall be owned by the client',
    'confidentiality clause: vendor shall not disclose client information to third parties',
    'warranty clause: vendor warrants services will conform to specifications for 90 days',
    'dispute resolution clause: disputes shall be resolved by arbitration',
    'force majeure clause: neither party liable for delays beyond reasonable control',
    'audit rights clause: client may audit vendor compliance annually',
]


def generate_document(idx: int) -> str:
    vendor = random.choice(VENDOR_NAMES)
    year = random.choice([2024, 2025])
    contract_value = random.randint(50, 500) * 1000
    selected_clauses = random.sample(CLAUSES, k=random.randint(3, 6))

    doc = f"""VENDOR SERVICES AGREEMENT

Agreement No: VSA-{idx:04d}-{random.randint(1000, 9999)}
Vendor: {vendor}
Contract Year: {year}
Annual Contract Value: USD {contract_value:,}

TERMS AND CONDITIONS

"""
    for i, clause in enumerate(selected_clauses, 1):
        doc += f"Clause {i}.{random.randint(1, 5)}: {clause.capitalize()}.\n\n"

    doc += f"""SIGNATURES

This agreement is entered into as of January 1, {year}.

[Synthetic document — generated for demo purposes only]
"""
    return doc


def main() -> None:
    parser = argparse.ArgumentParser(description='Generate synthetic vendor contract documents')
    parser.add_argument('--count', type=int, default=5, help='Number of documents to generate')
    parser.add_argument('--format', choices=['json', 'lambda-payload', 'files'],
                        default='json', help='Output format')
    parser.add_argument('--output-dir', default='scripts/output',
                        help='Output directory for files format')
    args = parser.parse_args()

    documents = [generate_document(i) for i in range(args.count)]

    if args.format == 'json':
        print(json.dumps(documents))
    elif args.format == 'lambda-payload':
        print(json.dumps({'documents': documents}))
    elif args.format == 'files':
        import os
        os.makedirs(args.output_dir, exist_ok=True)
        for i, doc in enumerate(documents):
            path = os.path.join(args.output_dir, f'contract_{i:04d}.txt')
            with open(path, 'w') as f:
                f.write(doc)
        print(f'Generated {len(documents)} documents in {args.output_dir}/')


if __name__ == '__main__':
    main()
