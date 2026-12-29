/**
 * Every notification the app sends, by type, with its built-in text. Admins can
 * change the text (English and Bangla) or switch a type off; without a change the
 * built-in text is used. Texts can show on a locked screen, so they never name a
 * medicine, condition, doctor or specialty.
 *
 * `variables` are the {{placeholders}} a text may use; the sender fills them in.
 */
export type TemplateDefault = {
  name: string;
  /** security notices cannot be switched off */
  required?: boolean;
  variables?: string[];
  titleEn: string;
  bodyEn: string;
};

export const TEMPLATE_CATALOG: Record<string, TemplateDefault> = {
  APPOINTMENT_REMINDER: {
    name: 'Appointment reminder',
    variables: ['when'],
    titleEn: 'Appointment reminder',
    bodyEn: 'You have an appointment on {{when}}.',
  },
  APPOINTMENT_REMINDER_SOON: {
    name: 'Appointment starting soon',
    variables: ['when'],
    titleEn: 'Appointment reminder',
    bodyEn: 'Your appointment starts soon ({{when}}).',
  },
  MEDICATION_REMINDER: {
    name: 'Medicine reminder',
    titleEn: 'Medication reminder',
    bodyEn: "It's time for your scheduled dose. Open the app to record it.",
  },
  APPOINTMENT_BOOKED: { name: 'New booking (to the doctor)', titleEn: 'New appointment', bodyEn: 'A patient booked an appointment with you. Open the app for details.' },
  // also sent, with its own text, when an online visit is paid ("Payment received"); an admin text replaces both
  APPOINTMENT_CONFIRMED: { name: 'Appointment confirmed', titleEn: 'Appointment confirmed', bodyEn: 'Your appointment is confirmed. Open the app for details.' },
  APPOINTMENT_REQUESTED: { name: 'Appointment requested', titleEn: 'Appointment requested', bodyEn: 'Your request was sent. You will be notified when it is confirmed.' },
  APPOINTMENT_RESCHEDULED: { name: 'Appointment moved (to the doctor)', titleEn: 'Appointment rescheduled', bodyEn: 'An appointment time has changed. Open the app for details.' },
  // several built-in texts (by the patient, the doctor, an online visit not held); an admin text replaces them all
  APPOINTMENT_CANCELLED: { name: 'Appointment cancelled', titleEn: 'Appointment cancelled', bodyEn: 'An appointment was cancelled. Open the app for details.' },
  APPOINTMENT_CHECKED_IN: { name: 'Patient arrived (to the doctor)', titleEn: 'Patient checked in', bodyEn: 'A patient has checked in for an appointment.' },
  APPOINTMENT_RELEASED: { name: 'Unpaid booking released', titleEn: 'Booking released', bodyEn: 'Your booking was released because the payment was not completed in time.' },
  CONSULTATION_COMPLETED: { name: 'Visit completed', titleEn: 'Consultation completed', bodyEn: 'Your consultation is complete. Open the app to see the follow-up plan.' },
  VIDEO_CALL_READY: { name: 'Video call ready', titleEn: 'It is your turn', bodyEn: 'Your doctor is ready. Open the app to join the video call.' },
  INTAKE_SUBMITTED: { name: 'Pre-visit form received (to the doctor)', titleEn: 'Pre-visit form received', bodyEn: 'A patient sent their pre-visit form. Open the app to read it.' },
  VISIT_SUMMARY_READY: { name: 'Visit summary ready', titleEn: 'Visit summary ready', bodyEn: 'Your doctor shared a summary of your visit. Open the app to read it.' },
  PRESCRIPTION_ISSUED: { name: 'New prescription', titleEn: 'New prescription', bodyEn: 'Your doctor issued a prescription. Open the app to view it.' },
  PRESCRIPTION_CANCELLED: { name: 'Prescription cancelled', titleEn: 'Prescription cancelled', bodyEn: 'A prescription was cancelled by your doctor. Open the app for details.' },
  RECORD_SHARED: { name: 'Document shared (to the doctor)', titleEn: 'Document shared with you', bodyEn: 'A patient shared a document with you. Open the app to view it.' },
  PAYMENT_REFUND_STARTED: { name: 'Refund started', titleEn: 'Refund started', bodyEn: 'We are returning your payment. Open the app for details.' },
  PAYMENT_REFUNDED: { name: 'Refund sent', titleEn: 'Refund sent', bodyEn: 'Your payment has been returned. It can take a few working days to reach you.' },
  SUPPORT_REPLY: { name: 'Support reply', titleEn: 'Support replied', bodyEn: 'There is a new reply to your support ticket.' },
  SUPPORT_RESOLVED: { name: 'Support request resolved', titleEn: 'Ticket resolved', bodyEn: 'Your support ticket was marked as resolved. Reply if you still need help.' },
  ACCOUNT_DELETION_REJECTED: { name: 'Account deletion not done', titleEn: 'Account deletion update', bodyEn: 'Your account deletion request needs attention. Please open the app or contact support.' },
  SECURITY_PASSWORD_CHANGED: {
    name: 'Password changed',
    required: true,
    titleEn: 'Password changed',
    bodyEn: "Your account password was changed. If this wasn't you, reset your password and contact support.",
  },
  SECURITY_MFA_ENABLED: { name: 'Two-factor sign-in on', required: true, titleEn: 'Two-factor sign-in on', bodyEn: 'Two-factor sign-in was turned on for your account.' },
  SECURITY_MFA_DISABLED: {
    name: 'Two-factor sign-in off',
    required: true,
    titleEn: 'Two-factor sign-in off',
    bodyEn: "Two-factor sign-in was turned off. If this wasn't you, change your password now.",
  },
  SECURITY_RECOVERY_CODE_USED: {
    name: 'Recovery code used',
    required: true,
    titleEn: 'Recovery code used',
    bodyEn: "A recovery code was used to sign in. If this wasn't you, change your password now.",
  },
  SECURITY_DELETION_REQUESTED: {
    name: 'Account deletion requested',
    required: true,
    titleEn: 'Account deletion requested',
    bodyEn: "We received a request to delete your account. If this wasn't you, cancel it in the app and change your password.",
  },
};

export const isRequired = (key: string) => key.startsWith('SECURITY_') || !!TEMPLATE_CATALOG[key]?.required;

/** Fill {{name}} placeholders; unknown ones are left empty so no raw braces reach a phone. */
export function fill(text: string, vars: Record<string, string> = {}) {
  return text.replace(/\{\{\s*([a-zA-Z]+)\s*\}\}/g, (_, name: string) => vars[name] ?? '');
}

/** placeholders a text uses that the type does not offer */
export function unknownVariables(key: string, text: string) {
  const allowed = new Set(TEMPLATE_CATALOG[key]?.variables ?? []);
  return [...text.matchAll(/\{\{\s*([a-zA-Z]+)\s*\}\}/g)].map((m) => m[1]!).filter((v) => !allowed.has(v));
}
