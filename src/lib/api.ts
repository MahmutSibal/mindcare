import { invoke } from "@tauri-apps/api/core";
import { fromBase64, toBase64 } from "./share";

const IS_ANDROID = typeof navigator !== "undefined" && /Android/i.test(navigator.userAgent);

/** Android: dosya, 1 MB'lık base64 parçalarıyla okunur (büyük ham bayt yanıtı orada boş gelebiliyor). */
async function chunkParts(cmd: "read_material_chunk" | "get_patient_file_chunk", id: string): Promise<Uint8Array<ArrayBuffer>[]> {
  const SIZE = 1024 * 1024;
  let cur = await invoke<{ total: number; data: string }>(cmd, { id, offset: 0, length: SIZE });
  const total = cur.total;
  const parts: Uint8Array<ArrayBuffer>[] = [];
  let off = 0;
  for (;;) {
    const bytes = fromBase64(cur.data);
    if (bytes.length === 0) break;
    parts.push(bytes);
    off += bytes.length;
    if (off >= total) break;
    cur = await invoke<{ total: number; data: string }>(cmd, { id, offset: off, length: SIZE });
  }
  if (off < total) throw new Error(`Dosya eksik okundu (${off} / ${total} bayt). Eşitlemeyi yeniden deneyin.`);
  return parts;
}

async function readChunked(cmd: "read_material_chunk" | "get_patient_file_chunk", id: string): Promise<ArrayBuffer> {
  const parts = await chunkParts(cmd, id);
  const out = new Uint8Array(parts.reduce((n, p) => n + p.length, 0));
  let off = 0;
  for (const p of parts) {
    out.set(p, off);
    off += p.length;
  }
  return out.buffer;
}

/** Büyük dosyalar (video) için: içerik tek bir dev ArrayBuffer yerine parçalı Blob olarak toplanır. */
export async function readMaterialBlob(id: string, type: string): Promise<Blob> {
  if (IS_ANDROID) return new Blob(await chunkParts("read_material_chunk", id), { type });
  return new Blob([asBuffer(await invoke<unknown>("read_material", { id }))], { type });
}

/**
 * Telefondan seçilen videoyu uygulamanın kendi alanına parça parça kopyalar (bellek şişmez). Başarısız olursa
 * yarım kalan kayıt ve dosya silinir.
 */
export async function addVideoMaterial(
  input: { title: string; name: string; description?: string; patient_id?: string },
  file: File,
  onProgress: (ratio: number) => void,
): Promise<string> {
  const PART = 1.5 * 1024 * 1024;
  const id = await invoke<string>("begin_video_material", {
    title: input.title,
    name: input.name,
    description: input.description ?? null,
    patientId: input.patient_id ?? null,
  });
  try {
    let off = 0;
    while (off < file.size) {
      const buf = new Uint8Array(await file.slice(off, off + PART).arrayBuffer());
      if (buf.length === 0) break;
      await invoke<number>("append_video_part", { id, offset: off, data: toBase64(buf) });
      off += buf.length;
      onProgress(Math.min(1, off / file.size));
    }
    await invoke<number>("finish_video_material", { id });
    return id;
  } catch (e) {
    await invoke("delete_material", { id }).catch(() => {});
    throw e;
  }
}

/** Ham bayt yanıtı: Android'in yedek iletişim yolunda sayı dizisi olarak gelebilir; her durumda ArrayBuffer'a çevrilir. */
function asBuffer(v: unknown): ArrayBuffer {
  if (v instanceof ArrayBuffer) return v;
  if (ArrayBuffer.isView(v)) return v.buffer.slice(v.byteOffset, v.byteOffset + v.byteLength) as ArrayBuffer;
  if (Array.isArray(v)) return new Uint8Array(v as number[]).buffer;
  throw new Error("Dosya içeriği alınamadı.");
}

export type PatientStatus = "active" | "passive";

export interface Patient {
  id: string;
  full_name: string;
  birth_date: string | null;
  phone: string | null;
  email: string | null;
  status: PatientStatus;
  created_at: string;
  completed_sessions: number;
  last_session_date: string | null;
  next_appointment: string | null;
  /** Acil durumda aranacak kişi ve telefonu. */
  emergency_contact: string | null;
  emergency_phone: string | null;
  /** Terapistin risk notu (kendine zarar riski, kriz planı vb.). */
  risk_note: string | null;
  /** Danışanın çevrim içi görüşme onamını en son verdiği an (UTC). */
  consent_at: string | null;
  /** Başvuru nedeni: danışanın gelme nedeni. */
  intake_reason: string | null;
}

export interface PatientInput {
  full_name: string;
  birth_date?: string | null;
  phone?: string | null;
  email?: string | null;
  status?: PatientStatus;
  emergency_contact?: string | null;
  emergency_phone?: string | null;
  risk_note?: string | null;
  intake_reason?: string | null;
}

export interface DrawingMeta {
  id: string;
  title: string;
  prompt: string | null;
  session_number: number | null;
  created_at: string;
}

export interface PatientFileMeta {
  id: string;
  name: string;
  mime: string;
  size: number;
  session_number: number | null;
  created_at: string;
}

export interface TherapyGroup {
  id: string;
  name: string;
  description: string | null;
  status: "active" | "passive";
  member_count: number;
  session_count: number;
}

export interface GroupMember {
  patient_id: string;
  full_name: string;
}

export interface GroupSession {
  id: string;
  group_id: string;
  session_number: number;
  started_at: string;
  ended_at: string | null;
  note: string | null;
}

export interface AssistantAnswer {
  text: string;
  sources: { title: string; uri: string }[];
  queries: string[];
  grounded: boolean;
  model: string;
  docs: { label: string; title: string }[];
}

export type SubstanceKind = "medication" | "substance";

export interface Substance {
  id: string;
  patient_id: string;
  kind: SubstanceKind;
  name: string;
  dose: string | null;
  frequency: string | null;
  started_on: string | null;
  active: boolean;
  note: string | null;
  created_at: string;
}

export interface SubstanceInput {
  patient_id: string;
  kind: SubstanceKind;
  name: string;
  dose?: string;
  frequency?: string;
  started_on?: string;
  active: boolean;
  note?: string;
}

export type SessionStatus = "planned" | "in_progress" | "completed" | "cancelled";

export interface Session {
  id: string;
  patient_id: string;
  patient_name: string;
  session_number: number;
  session_date: string;
  duration_seconds: number;
  status: SessionStatus;
}

export interface Note {
  id: string;
  session_id: string;
  session_number: number;
  session_date: string;
  note_content: string;
  created_at: string;
  updated_at: string | null;
}

export type AppointmentStatus = "scheduled" | "completed" | "cancelled" | "no_show";

export interface Appointment {
  id: string;
  patient_id: string;
  patient_name: string;
  appointment_date: string;
  duration_minutes: number;
  status: AppointmentStatus;
}

export type MaterialCategory = "video" | "image" | "quote" | "test" | "document";

export interface Material {
  id: string;
  title: string;
  category: MaterialCategory;
  file_path: string;
  description: string | null;
  created_at: string;
  /** Boşsa genel kütüphane; doluysa yalnızca bu danışana özel. */
  patient_id: string | null;
  /** Dosya bu cihazda açılabilir mi (başka cihazdan eşitlenen video gibi kayıtlarda yoktur). */
  available: boolean;
  /** Konu başlığı; boşsa başlıksız. */
  topic: string | null;
}

export interface Test {
  id: string;
  title: string;
  instructions: string | null;
  definition_json: string;
  created_at: string;
  updated_at: string | null;
  /** Boşsa genel kütüphane; doluysa yalnızca bu danışana özel. */
  patient_id: string | null;
  /** Konu başlığı; boşsa başlıksız. */
  topic: string | null;
}

export interface TestResult {
  id: string;
  patient_id: string;
  session_id: string | null;
  session_number: number | null;
  test_id: string | null;
  test_title: string;
  definition_json: string;
  answers_json: string;
  total_score: number | null;
  completed_at: string;
}

export type HomeworkStatus = "assigned" | "done" | "partial" | "not_done";

export interface Homework {
  id: string;
  patient_id: string;
  session_id: string | null;
  session_number: number | null;
  title: string;
  description: string | null;
  due_date: string | null;
  status: HomeworkStatus;
  review_note: string | null;
  delivered_at: string | null;
  reviewed_at: string | null;
  created_at: string;
}

export interface AppStatus {
  ready: boolean;
  error: string | null;
  cipher_version: string | null;
  db_path: string;
}

export const api = {
  appStatus: () => invoke<AppStatus>("app_status"),

  listPatients: () => invoke<Patient[]>("list_patients"),
  getPatient: (id: string) => invoke<Patient>("get_patient", { id }),
  createPatient: (input: PatientInput) => invoke<string>("create_patient", { input }),
  updatePatient: (id: string, input: PatientInput) => invoke<void>("update_patient", { id, input }),
  deletePatient: (id: string) => invoke<void>("delete_patient", { id }),
  recordPatientConsent: (id: string) => invoke<void>("record_patient_consent", { id }),

  saveDrawing: (input: {
    patient_id: string;
    session_id: string | null;
    title: string;
    prompt?: string;
    png_base64: string;
  }) => invoke<string>("save_drawing", { input }),
  listDrawings: (patientId: string) => invoke<DrawingMeta[]>("list_drawings", { patientId }),
  getDrawing: (id: string) => invoke<string>("get_drawing", { id }),
  deleteDrawing: (id: string) => invoke<void>("delete_drawing", { id }),

  listSubstances: (patientId: string) => invoke<Substance[]>("list_substances", { patientId }),
  saveSubstance: (id: string | null, input: SubstanceInput) => invoke<string>("save_substance", { id, input }),
  deleteSubstance: (id: string) => invoke<void>("delete_substance", { id }),

  listSessions: (patientId?: string) =>
    invoke<Session[]>("list_sessions", { patientId: patientId ?? null }),
  startSession: (patientId: string) => invoke<Session>("start_session", { patientId }),
  finishSession: (id: string, durationSeconds: number) =>
    invoke<void>("finish_session", { id, durationSeconds }),
  updateSessionDuration: (id: string, durationSeconds: number) =>
    invoke<void>("update_session_duration", { id, durationSeconds }),
  cancelSession: (id: string) => invoke<void>("cancel_session", { id }),

  listNotes: (patientId: string) => invoke<Note[]>("list_notes", { patientId }),
  saveNote: (sessionId: string, content: string) => invoke<string>("save_note", { sessionId, content }),
  getSessionNote: (sessionId: string) => invoke<string | null>("get_session_note", { sessionId }),
  deleteSessionNote: (sessionId: string) => invoke<void>("delete_session_note", { sessionId }),
  deleteTestResult: (id: string) => invoke<void>("delete_test_result", { id }),
  /** `withItems`: seansa bağlı test sonuçları, ödevler, çizimler, dosyalar ve kayıtlar da silinsin. */
  deleteSession: (id: string, withItems: boolean) => invoke<void>("delete_session", { id, withItems }),

  listAppointments: (patientId?: string) =>
    invoke<Appointment[]>("list_appointments", { patientId: patientId ?? null }),
  createAppointment: (input: { patient_id: string; appointment_date: string; duration_minutes?: number }) =>
    invoke<string>("create_appointment", { input }),
  setAppointmentStatus: (id: string, status: AppointmentStatus) =>
    invoke<void>("set_appointment_status", { id, status }),
  deleteAppointment: (id: string) => invoke<void>("delete_appointment", { id }),

  /** Danışanın gönderdiği dosyayı kaydeder; içerik ham bayt, bilgiler üst bilgi olarak gider. */
  savePatientFile: (patientId: string, sessionId: string | null, name: string, mime: string, bytes: Uint8Array) =>
    IS_ANDROID
      ? invoke<string>("save_patient_file_b64", { patientId, sessionId, name, mime, data: toBase64(bytes) })
      : invoke<string>("save_patient_file", bytes, {
          headers: { "x-patient-id": patientId, "x-session-id": sessionId ?? "", "x-name": encodeURIComponent(name), "x-mime": mime },
        }),
  listPatientFiles: (patientId: string) => invoke<PatientFileMeta[]>("list_patient_files", { patientId }),
  getPatientFile: (id: string) => (IS_ANDROID ? readChunked("get_patient_file_chunk", id) : invoke<unknown>("get_patient_file", { id }).then(asBuffer)),
  exportPatientFile: (id: string, dest: string) => invoke<void>("export_patient_file", { id, dest }),
  deletePatientFile: (id: string) => invoke<void>("delete_patient_file", { id }),

  listGroups: () => invoke<TherapyGroup[]>("list_groups"),
  saveGroup: (id: string | null, input: { name: string; description?: string; status?: "active" | "passive" }) =>
    invoke<string>("save_group", { id, input }),
  deleteGroup: (id: string) => invoke<void>("delete_group", { id }),
  listGroupMembers: (groupId: string) => invoke<GroupMember[]>("list_group_members", { groupId }),
  setGroupMembers: (groupId: string, patientIds: string[]) => invoke<void>("set_group_members", { groupId, patientIds }),
  listGroupSessions: (groupId: string) => invoke<GroupSession[]>("list_group_sessions", { groupId }),
  startGroupSession: (groupId: string) => invoke<GroupSession>("start_group_session", { groupId }),
  saveGroupSessionNote: (id: string, note: string | null, finish: boolean) =>
    invoke<void>("save_group_session_note", { id, note, finish }),
  markGroupSessionFinished: (id: string) => invoke<void>("finish_group_session", { id }),
  listGroupMemberNotes: (groupSessionId: string) =>
    invoke<{ patient_id: string; note: string }[]>("list_group_member_notes", { groupSessionId }),
  saveGroupMemberNote: (groupSessionId: string, patientId: string, note: string) =>
    invoke<void>("save_group_member_note", { groupSessionId, patientId, note }),

  askAssistant: (history: { role: "user" | "model"; text: string }[], question: string) =>
    invoke<AssistantAnswer>("ask_assistant", { history, question }),
  checkAssistant: () => invoke<void>("check_assistant"),

  listMaterials: () => invoke<Material[]>("list_materials"),
  createMaterial: (input: { title: string; category: MaterialCategory; file_path: string; description?: string; patient_id?: string }) =>
    invoke<string>("create_material", { input }),
  /** Telefonda ve bilgisayarda: seçilen görsel/belgenin içeriği ham bayt olarak veritabanına kaydedilir. */
  addMaterialFile: (
    input: { title: string; name: string; category: "image" | "document"; description?: string; patient_id?: string },
    bytes: Uint8Array,
  ) =>
    // Android'de ham bayt gövdesi iletilemez; orada içerik base64 metni olarak gider.
    IS_ANDROID
      ? invoke<string>("add_material_file_b64", {
          title: input.title,
          name: input.name,
          category: input.category,
          description: input.description ?? null,
          patientId: input.patient_id ?? null,
          data: toBase64(bytes),
        })
      : invoke<string>("add_material_file", bytes, {
          headers: {
            "x-title": encodeURIComponent(input.title),
            "x-name": encodeURIComponent(input.name),
            "x-category": input.category,
            "x-description": encodeURIComponent(input.description ?? ""),
            "x-patient-id": input.patient_id ?? "",
          },
        }),
  deleteMaterial: (id: string) => invoke<void>("delete_material", { id }),
  /** Materyali bir konu başlığına taşır; boş başlık = başlıksız. */
  setMaterialTopic: (id: string, topic: string) => invoke<void>("set_material_topic", { id, topic: topic.trim() || null }),
  setTestTopic: (id: string, topic: string) => invoke<void>("set_test_topic", { id, topic: topic.trim() || null }),
  /** Kütüphanedeki materyal dosyasının ham içeriği. */
  readMaterial: (id: string) => (IS_ANDROID ? readChunked("read_material_chunk", id) : invoke<unknown>("read_material", { id }).then(asBuffer)),
  openMaterial: (id: string) => invoke<void>("open_material", { id }),

  listTests: () => invoke<Test[]>("list_tests"),
  saveTest: (id: string | null, input: { title: string; instructions?: string; definition_json: string; patient_id?: string }) =>
    invoke<string>("save_test", { id, input }),
  deleteTest: (id: string) => invoke<void>("delete_test", { id }),
  saveTestResult: (input: {
    patient_id: string;
    session_id: string | null;
    test_id: string | null;
    test_title: string;
    definition_json: string;
    answers_json: string;
  }) => invoke<TestResult>("save_test_result", { input }),
  listTestResults: (patientId: string) => invoke<TestResult[]>("list_test_results", { patientId }),

  listHomework: (patientId: string) => invoke<Homework[]>("list_homework", { patientId }),
  createHomework: (input: {
    patient_id: string;
    session_id: string | null;
    title: string;
    description?: string;
    due_date?: string;
  }) => invoke<Homework>("create_homework", { input }),
  reviewHomework: (id: string, status: HomeworkStatus, reviewNote?: string) =>
    invoke<void>("review_homework", { id, status, reviewNote: reviewNote ?? null }),
  markHomeworkDelivered: (id: string) => invoke<void>("mark_homework_delivered", { id }),
  deleteHomework: (id: string) => invoke<void>("delete_homework", { id }),

  /** Cloudflare TURN ayarlıysa bu görüşme için geçici ICE sunucuları; ayarlı değilse `null`. */
  generateTurnServers: () => invoke<RTCIceServer[] | null>("generate_turn_servers"),

  getSettings: () => invoke<Record<string, string>>("get_settings"),
  setSetting: (key: string, value: string) => invoke<void>("set_setting", { key, value }),

  backupDatabase: (dest: string) => invoke<void>("backup_database", { dest }),
  restoreDatabase: (src: string) => invoke<void>("restore_database", { src }),

  verifyAppPin: (pin: string) => invoke<boolean>("verify_app_pin", { pin }),
  setAppPin: (pin: string, current?: string) => invoke<void>("set_app_pin", { pin, current: current ?? null }),
  clearAppPin: (pin: string) => invoke<void>("clear_app_pin", { pin }),

  billingSummary: () => invoke<BillingRow[]>("billing_summary"),
  listLedger: (patientId: string) => invoke<LedgerEntry[]>("list_ledger", { patientId }),
  addLedgerEntry: (input: { patient_id: string; kind: "charge" | "payment"; amount_cents: number; entry_date: string; note?: string }) =>
    invoke<string>("add_ledger_entry", { input }),
  deleteLedgerEntry: (id: string) => invoke<void>("delete_ledger_entry", { id }),
  setPatientFee: (patientId: string, feeCents: number | null) => invoke<void>("set_patient_fee", { patientId, feeCents }),

  saveTextFile: (dest: string, content: string) => invoke<void>("save_text_file", { dest, content }),
  startRecording: (patientId: string, sessionId: string | null, mime: string, consentAt: string) =>
    invoke<string>("start_recording", { patientId, sessionId, mime, consentAt }),
  appendRecordingChunk: (id: string, seq: number, bytes: Uint8Array) =>
    invoke<void>("append_recording_chunk", bytes, { headers: { "x-recording-id": id, "x-seq": String(seq) } }),
  finishRecording: (id: string, durationSeconds: number) => invoke<void>("finish_recording", { id, durationSeconds }),
  listRecordings: (patientId: string) => invoke<RecordingMeta[]>("list_recordings", { patientId }),
  getRecordingChunk: (id: string, seq: number) => invoke<ArrayBuffer>("get_recording_chunk", { id, seq }),
  deleteRecording: (id: string) => invoke<void>("delete_recording", { id }),
  exportPatientData: (patientId: string, dest: string) => invoke<void>("export_patient_data", { patientId, dest }),

  getRecoveryKey: () => invoke<string>("get_recovery_key"),
  confirmRecoveryKey: (input: string) => invoke<void>("confirm_recovery_key", { input }),
  unlockWithRecoveryKey: (recoveryKey: string) => invoke<void>("unlock_with_recovery_key", { recoveryKey }),
  restoreWithRecoveryKey: (src: string, recoveryKey: string) =>
    invoke<void>("restore_with_recovery_key", { src, recoveryKey }),
};

export interface RecordingMeta {
  id: string;
  session_number: number | null;
  mime: string;
  duration_seconds: number;
  size: number;
  chunks: number;
  consent_at: string | null;
  created_at: string;
  finished: boolean;
}
export interface LedgerEntry {
  id: string;
  kind: "charge" | "payment";
  amount_cents: number;
  entry_date: string;
  note: string | null;
}
export interface BillingRow {
  patient_id: string;
  patient_name: string;
  session_fee_cents: number | null;
  charged_cents: number;
  paid_cents: number;
}

/** Ayarlar tablosunda kurtarma anahtarının doğrulandığı zamanı tutan anahtar. */
export const RECOVERY_CONFIRMED_KEY = "recovery_key_confirmed_at";

export function errorText(e: unknown): string {
  if (typeof e === "string") return e;
  if (e instanceof Error) return e.message;
  return "Beklenmeyen bir hata oluştu.";
}
