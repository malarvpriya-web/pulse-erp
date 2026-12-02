import VendorManagement from './VendorManagement';

/**
 * Sourcing → RFQs & Quotes (30 Nov 26 audit). RFQs used to live as a tab inside
 * the Vendor Master page, while RFx Evaluation (the next tab in Sourcing) could
 * also create them. This is now the one place an RFQ is raised, sent, quoted
 * and awarded; RFx Evaluation scores the quotes it collects.
 */
export default function RfqWorkspace(props) {
  return <VendorManagement mode="rfq" {...props} />;
}
