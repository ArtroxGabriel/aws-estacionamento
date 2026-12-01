import type {
  AuditEvent,
  AvailableSpotsResponse,
  Session,
  SessionStatusFilter,
} from "../types/api";

const BASE_URL = (import.meta.env.VITE_API_BASE_URL ?? "/api").replace(/\/$/, "");

export const NETWORK_ERROR_MESSAGE = "Não foi possível conectar à API.";
export const INVALID_PLATE_MESSAGE =
  "Placa inválida. Formatos aceitos: ABC1D23 ou ABC1234 (Brasil/Uruguai), AB123CD ou ABC123 (Argentina), ABCD123 (Paraguai).";

export class ApiError extends Error {
  status: number; // 0 = falha de rede
  message: string;
  code?: string; // código estável das rotas da cancela (ex.: payment_pending)

  constructor(status: number, message: string, code?: string) {
    super(message);
    this.name = "ApiError";
    this.status = status;
    this.message = message;
    this.code = code;
  }
}

function parseJson(text: string): unknown {
  try {
    return JSON.parse(text);
  } catch {
    return undefined;
  }
}

function codeFromBody(body: unknown): string | undefined {
  if (typeof body === "object" && body !== null && "code" in body) {
    const { code } = body;
    if (typeof code === "string" && code !== "") return code;
  }
  return undefined;
}

// A API responde erros com `{"error":"..."}`, mas com Content-Type text/plain (http.Error),
// por isso o corpo é sempre lido como texto e o JSON é tentado sem confiar no header.
function errorFromBody(body: unknown): string | undefined {
  if (typeof body === "object" && body !== null && "error" in body) {
    const { error } = body;
    if (typeof error === "string" && error !== "") return error;
  }
  return undefined;
}

async function request<T>(path: string, init?: RequestInit): Promise<T> {
  let res: Response;
  try {
    res = await fetch(`${BASE_URL}${path}`, init);
  } catch (err) {
    if (err instanceof TypeError) throw new ApiError(0, NETWORK_ERROR_MESSAGE);
    throw err;
  }

  const text = await res.text();
  const body = parseJson(text);

  if (!res.ok) {
    const message = errorFromBody(body) ?? (text.trim() || res.statusText);
    throw new ApiError(res.status, message, codeFromBody(body));
  }
  if (body === undefined) {
    throw new ApiError(res.status, "Resposta inválida da API.");
  }
  return body as T;
}

export async function getAvailableSpots(): Promise<number> {
  const data = await request<AvailableSpotsResponse>("/spots/available");
  return data.available_spots;
}

export function createEntry(photo: File): Promise<Session> {
  const form = new FormData();
  form.append("photo", photo);
  // Sem Content-Type manual: o navegador define o boundary do multipart.
  return request<Session>("/entries", { method: "POST", body: form });
}

// A API responde a lista crua, e `null` quando não há sessões.
export async function listSessions(status: SessionStatusFilter = "PARKED"): Promise<Session[]> {
  const data = await request<Session[] | null>(`/sessions?status=${encodeURIComponent(status)}`);
  return data ?? [];
}

// A API não expõe GET /sessions/{id}: a sessão é localizada na listagem completa.
export async function getSession(id: string): Promise<Session> {
  const session = (await listSessions("ALL")).find((s) => s.id === id);
  if (!session) throw new ApiError(404, "session not found");
  return session;
}

export function payExit(id: string): Promise<Session> {
  return request<Session>(`/exits/${encodeURIComponent(id)}/pay`, { method: "POST" });
}

// Cancela de saída: abre para um carro PAID. Erros trazem `code`: payment_pending,
// already_exited, plate_not_found, session_not_found, invalid_plate, invalid_ticket.
export function exitByPlate(plate: string): Promise<Session> {
  return request<Session>("/barrier/exit/plate", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ plate }),
  });
}

export function exitByTicket(ticketId: string): Promise<Session> {
  return request<Session>("/barrier/exit/ticket", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ ticket_id: ticketId }),
  });
}

// Cancela de saída por foto: envia a imagem para a API ler a placa via OCR e abrir
// se o carro estiver pago. Se não conseguir ler, retorna 422 com code `plate_unreadable`.
export function exitByPhoto(photo: File): Promise<Session> {
  const form = new FormData();
  form.append("photo", photo);
  return request<Session>("/barrier/exit/photo", { method: "POST", body: form });
}

// Foto de entrada da sessão, servida pela API a partir do armazenamento de objetos.
// É uma URL para <img>/<a>, não uma chamada fetch: 404 se a sessão ou a foto não existir.
export function sessionPhotoUrl(id: string): string {
  return `${BASE_URL}/sessions/${encodeURIComponent(id)}/photo`;
}

// Placa digitada pelo operador numa sessão estacionada: preenche a que o OCR não leu ou
// corrige uma leitura errada. É opcional; o ticket paga com ou sem placa.
export function updatePlate(id: string, plate: string): Promise<Session> {
  return request<Session>(`/sessions/${encodeURIComponent(id)}`, {
    method: "PATCH",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ license_plate: plate }),
  });
}

// Exclui a sessão (e a foto no S3). A API devolve a sessão excluída.
export function deleteSession(id: string): Promise<Session> {
  return request<Session>(`/sessions/${encodeURIComponent(id)}`, { method: "DELETE" });
}

// A API devolve os 50 eventos mais recentes (lista crua, ou `null` se vazia).
export async function listAuditEvents(): Promise<AuditEvent[]> {
  const data = await request<AuditEvent[] | null>("/audit");
  return data ?? [];
}

// Falhas que tendem a se resolver sozinhas (rede, troca de instância no ALB, sobrecarga):
// vale tentar de novo. Demais 4xx são definitivos.
export function isTransientError(err: unknown): boolean {
  return err instanceof ApiError && (err.status === 0 || err.status === 429 || err.status >= 500);
}

// Converte um erro em mensagem para a interface (seção 3.3 de docs/frontend.md).
export function errorMessage(
  err: unknown,
  context: "session" | "resource" | "plate" | "entry" = "resource",
): string {
  if (!(err instanceof ApiError)) return "Erro inesperado. Tente novamente.";
  if (err.status === 0) return NETWORK_ERROR_MESSAGE;
  if (context === "plate" && err.status === 400) return INVALID_PLATE_MESSAGE;
  if (context === "plate" && err.status === 409) {
    return "Só é possível alterar a placa de veículos que ainda estão no pátio.";
  }
  if (context === "entry" && err.status === 409) {
    return "Estacionamento lotado. Não há vagas disponíveis no momento.";
  }
  if (err.status === 404) {
    return context === "session" ? "Sessão não encontrada." : "Recurso não encontrado.";
  }
  if (err.status === 409) return "Este ticket já foi pago.";
  if (err.status === 413) return "A foto excede o tamanho máximo de 10 MB.";
  if (err.status >= 500) {
    const base = "Erro no servidor. Tente novamente.";
    return err.message ? `${base} (${err.message})` : base;
  }
  return err.message;
}
