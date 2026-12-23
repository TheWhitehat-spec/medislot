
export interface VisitDTO {
  visitId: string;
  patientId: string;
  doctorName: string;
  slotStart: string;
  slotEnd: string;
  status: string;
  channel: string;
  version: number;
  /** Reason for visit — omitted for receptionists on past visits (L7) and never sent to admins. */
  reasonForVisit?: string | null;
}
