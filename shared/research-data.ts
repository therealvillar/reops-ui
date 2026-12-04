export const researchKinds = ['assessments', 'permits', 'violations', 'licenses', 'deeds', 'transfers', 'mortgages', 'boardups', 'demolitions'] as const
export type ResearchKind = typeof researchKinds[number]
export type PublicRecord = Record<string, string | number | boolean | null>

// Field names checked against the live Philadelphia CARTO schemas on 2026-12-04.
export const researchFields: Record<ResearchKind, Record<string, string>> = {
  assessments: { location: 'Address', parcel_number: 'OPA account', market_value: 'Assessment', total_livable_area: 'Living area (sq ft)', total_area: 'Lot area (sq ft)', sale_date: 'Last sale', sale_price: 'Sale price', zoning: 'Zoning' },
  permits: { address: 'Address', permitnumber: 'Permit', permittype: 'Type', typeofwork: 'Work', approvedscopeofwork: 'Approved scope', permitissuedate: 'Issued', permitcompleteddate: 'Completed', status: 'Status', usecategories: 'Use', occupancytype: 'Occupancy', contractorname: 'Contractor', contractoraddress1: 'Contractor street', contractoraddress2: 'Address line 2', contractorcity: 'City', contractorstate: 'State', contractorzip: 'ZIP' },
  violations: { address: 'Address', violationnumber: 'Violation', violationcodetitle: 'Description', violationdate: 'Issued', violationstatus: 'Violation status', violationresolutiondate: 'Resolved', casenumber: 'Case', casestatus: 'Case status' },
  licenses: { address: 'Address', licensenum: 'License', licensetype: 'Type', licensestatus: 'Status', business_name: 'Business', legalname: 'Licensee', initialissuedate: 'First issued', mostrecentissuedate: 'Last issued', expirationdate: 'Expires', inactivedate: 'Inactive since', business_mailing_address: 'Business mailing address', ownercontact1name: 'Contact 1', ownercontact1mailingaddress: 'Contact 1 mailing address', ownercontact2name: 'Contact 2', ownercontact2mailingaddress: 'Contact 2 mailing address' },
  deeds: { street_address: 'Address', document_id: 'Document', document_type: 'Type', recording_date: 'Recorded', document_date: 'Signed', grantors: 'Seller / grantor', grantees: 'Buyer / grantee', total_consideration: 'Consideration', property_count: 'Properties in document' },
  transfers: { street_address: 'Address', document_id: 'Document', document_type: 'Type', recording_date: 'Recorded', grantors: 'Grantor', grantees: 'Grantee', total_consideration: 'Consideration' },
  mortgages: { street_address: 'Address', document_id: 'Document', document_type: 'Type', recording_date: 'Recorded', document_date: 'Signed', grantors: 'Grantor', grantees: 'Grantee' },
  boardups: { address: 'Address', casenumber: 'Case', workordertype: 'Work', workorderstatus: 'Status', casecreateddate: 'Opened', workordercompleteddate: 'Completed' },
  demolitions: { address: 'Address', caseorpermitnumber: 'Case / permit', typeofworkdescription: 'Work', start_date: 'Started', completed_date: 'Completed', status: 'Status', contractorname: 'Contractor' },
}

export const researchLabels: Record<ResearchKind, string> = {
  assessments: 'Assessments', permits: 'Permits', violations: 'Violations', licenses: 'Licenses',
  deeds: 'Deeds', transfers: 'Transfers', mortgages: 'Mortgages', boardups: 'Board-ups', demolitions: 'Demolitions',
}

export function orderedResearchColumns(kind: ResearchKind, saved?: string[]): string[] {
  const available = Object.keys(researchFields[kind])
  const preferred = [...new Set((saved ?? []).filter(key => available.includes(key)))]
  return [...preferred, ...available.filter(key => !preferred.includes(key))]
}

export function recordAddress(record: PublicRecord): string {
  return String(record.address ?? record.street_address ?? record.location ?? 'Public record')
}

export function recordCoordinates(record: PublicRecord): [number, number] | null {
  const lat = record.record_latitude, lng = record.record_longitude
  return typeof lat === 'number' && typeof lng === 'number' && Number.isFinite(lat) && Number.isFinite(lng) &&
    Math.abs(lat) <= 90 && Math.abs(lng) <= 180 ? [lat, lng] : null
}
