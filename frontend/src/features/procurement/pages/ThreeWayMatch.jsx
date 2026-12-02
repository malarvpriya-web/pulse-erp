import VendorManagement from './VendorManagement';

/**
 * Procurement → 3-Way Match (30 Nov 26 audit). It used to be a tab hidden inside
 * Vendor Center → Master, where nobody matching an invoice would look.
 */
export default function ThreeWayMatch(props) {
  return <VendorManagement mode="match" {...props} />;
}
