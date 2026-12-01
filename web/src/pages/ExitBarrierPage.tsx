import { useEffect, useRef, useState, type ChangeEvent, type FormEvent } from "react";
import Spinner from "../components/Spinner";
import {
  ApiError,
  errorMessage,
  exitByPhoto,
  exitByTicket,
  listSessions,
} from "../services/api";
import type { Session } from "../types/api";
import { formatDateTime, shortId } from "../utils/format";

// Totem da cancela de saída. Funciona como a cancela de entrada: recebe a foto da câmera,
// envia para o serviço ler a placa via OCR e abre se o carro estiver pago. Se não conseguir
// ler ou localizar a placa, libera o campo do ticket para o motorista digitar o código
// (simulando a leitura do código de barras do ticket de papel).

type Mode = "photo" | "ticket";

type Outcome =
  | { kind: "open"; session: Session }
  | { kind: "payment_pending" }
  | { kind: "already_exited" }
  | { kind: "plate_unreadable" }
  | { kind: "not_found"; mode: Mode }
  | { kind: "error"; message: string };

const TICKET_LENGTH = 32;
const MAX_PHOTO_BYTES = 10 * 1024 * 1024;

function validatePhoto(file: File | undefined): string | undefined {
  if (!file) return "Selecione a foto do veículo.";
  if (!file.type.startsWith("image/")) return "O arquivo precisa ser uma imagem.";
  if (file.size > MAX_PHOTO_BYTES) return "A imagem deve ter no máximo 10 MB.";
  return undefined;
}

// O ticket impresso destaca os 8 primeiros caracteres. Um prefixo é resolvido para o ID
// completo entre as sessões conhecidas; só é aceito se apontar para uma sessão.
async function resolveTicket(input: string): Promise<string | undefined> {
  const value = input.trim().toLowerCase();
  if (value.length >= TICKET_LENGTH) return value;
  const matches = (await listSessions("ALL")).filter((s) => s.id.startsWith(value));
  return matches.length === 1 ? matches[0].id : undefined;
}

function outcomeFromError(err: unknown, mode: Mode): Outcome {
  if (err instanceof ApiError) {
    if (err.code === "payment_pending") return { kind: "payment_pending" };
    if (err.code === "already_exited") return { kind: "already_exited" };
    if (err.code === "plate_unreadable") return { kind: "plate_unreadable" };
    if (err.status === 404) return { kind: "not_found", mode };
  }
  return { kind: "error", message: errorMessage(err) };
}

const buttonBase =
  "inline-flex items-center justify-center gap-2 rounded-md px-4 py-2 font-medium disabled:cursor-not-allowed";

export default function ExitBarrierPage() {
  const [mode, setMode] = useState<Mode>("photo");
  const [file, setFile] = useState<File>();
  const [fileError, setFileError] = useState<string>();
  const [previewUrl, setPreviewUrl] = useState<string>();
  const [ticket, setTicket] = useState("");
  const [sending, setSending] = useState(false);
  const [outcome, setOutcome] = useState<Outcome>();
  const sendingRef = useRef(false);
  const fileInputRef = useRef<HTMLInputElement>(null);

  useEffect(() => {
    if (!previewUrl) return;
    return () => URL.revokeObjectURL(previewUrl);
  }, [previewUrl]);

  function selectFile(selected: File | undefined) {
    setFile(selected);
    setPreviewUrl(selected ? URL.createObjectURL(selected) : undefined);
    if (!selected && fileInputRef.current) {
      fileInputRef.current.value = "";
    }
  }

  function handleFileChange(event: ChangeEvent<HTMLInputElement>) {
    const selected = event.target.files?.[0];
    const validation = selected ? validatePhoto(selected) : undefined;
    setOutcome(undefined);
    setFileError(validation);
    selectFile(validation ? undefined : selected);
  }

  function switchMode(next: Mode) {
    if (next !== "photo") selectFile(undefined);
    setMode(next);
    setFileError(undefined);
    setOutcome(undefined);
  }

  async function submit(event: FormEvent) {
    event.preventDefault();
    if (sendingRef.current) return;

    if (mode === "photo") {
      const validation = validatePhoto(file);
      if (validation || !file) {
        setFileError(validation);
        return;
      }
    }
    if (mode === "ticket" && ticket.trim() === "") {
      setOutcome({ kind: "error", message: "Digite o número do ticket." });
      return;
    }

    sendingRef.current = true;
    setSending(true);
    setOutcome(undefined);
    try {
      let session: Session;
      if (mode === "photo" && file) {
        session = await exitByPhoto(file);
        selectFile(undefined);
      } else {
        const id = await resolveTicket(ticket);
        if (!id) {
          setOutcome({ kind: "not_found", mode: "ticket" });
          return;
        }
        session = await exitByTicket(id);
        setTicket("");
      }
      setOutcome({ kind: "open", session });
    } catch (err) {
      const next = outcomeFromError(err, mode);
      setOutcome(next);
      // Quando a câmera não consegue ler ou localizar a placa, leva direto ao ticket de papel.
      if (next.kind === "plate_unreadable" || (next.kind === "not_found" && mode === "photo")) {
        selectFile(undefined);
        setMode("ticket");
      }
    } finally {
      sendingRef.current = false;
      setSending(false);
    }
  }

  const open = outcome?.kind === "open";

  return (
    <div className="space-y-6">
      <h1 className="text-2xl font-bold">Cancela de Saída</h1>

      <BarrierLight open={open} />

      {outcome && <OutcomeMessage outcome={outcome} />}

      <form
        onSubmit={submit}
        noValidate
        className="max-w-md space-y-4 rounded-lg border border-slate-200 bg-white p-4 shadow-sm"
      >
        {mode === "photo" ? (
          <div className="space-y-3">
            <div className="space-y-1">
              <label htmlFor="exit-photo" className="block font-medium">
                Foto frontal do veículo
              </label>
              <input
                ref={fileInputRef}
                id="exit-photo"
                type="file"
                accept="image/*"
                capture="environment"
                onChange={handleFileChange}
                disabled={sending}
                aria-invalid={fileError !== undefined}
                aria-describedby={fileError ? "exit-photo-error" : undefined}
                className="block w-full text-sm file:mr-4 file:rounded-md file:border-0 file:bg-slate-100 file:px-4 file:py-2 file:font-medium hover:file:bg-slate-200"
              />
              {fileError && (
                <p id="exit-photo-error" className="text-sm text-red-700">
                  {fileError}
                </p>
              )}
              <p className="text-sm text-slate-600">
                Simula a câmera da saída. O serviço lê a placa e abre se o veículo estiver pago; se
                não conseguir ler, você pode usar o ticket de papel.
              </p>
            </div>

            {previewUrl && (
              <img
                src={previewUrl}
                alt="Pré-visualização da foto na saída"
                className="max-h-56 w-full rounded-md object-contain"
              />
            )}
          </div>
        ) : (
          <div className="space-y-1">
            <label htmlFor="exit-ticket" className="block font-medium">
              Número do ticket
            </label>
            <input
              id="exit-ticket"
              value={ticket}
              onChange={(e) => setTicket(e.target.value)}
              placeholder="9f2c4e1a"
              autoComplete="off"
              className="w-full rounded-md border border-slate-300 px-3 py-2 font-mono text-lg"
            />
            <p className="text-sm text-slate-600">
              Simula a leitura do código de barras do ticket. Os 8 caracteres em destaque bastam e
              funcionam com ou sem placa lida.
            </p>
          </div>
        )}

        <div className="flex flex-wrap gap-2">
          <button
            type="submit"
            disabled={sending || (mode === "photo" && !file)}
            className={`${buttonBase} bg-blue-600 text-white hover:bg-blue-700 disabled:bg-blue-400`}
          >
            {sending && <Spinner label="Consultando" className="size-4" />}
            {mode === "photo" ? (sending ? "Lendo placa..." : "Ler placa") : "Validar ticket"}
          </button>
          <button
            type="button"
            onClick={() => switchMode(mode === "photo" ? "ticket" : "photo")}
            disabled={sending}
            className={`${buttonBase} border border-slate-300 hover:bg-slate-100 disabled:opacity-60`}
          >
            {mode === "photo" ? "Digitar o ticket de papel" : "Voltar para a câmera"}
          </button>
        </div>
      </form>
    </div>
  );
}

function BarrierLight({ open }: { open: boolean }) {
  return (
    <div
      aria-hidden="true"
      className={`flex h-16 max-w-md items-center justify-center rounded-lg text-lg font-bold tracking-wide text-white ${
        open ? "bg-green-600" : "bg-red-600"
      }`}
    >
      {open ? "CANCELA ABERTA" : "CANCELA FECHADA"}
    </div>
  );
}

function OutcomeMessage({ outcome }: { outcome: Outcome }) {
  const box = "max-w-md rounded-md border px-4 py-3 text-sm";
  switch (outcome.kind) {
    case "open": {
      const s = outcome.session;
      return (
        <div role="status" className={`${box} border-green-300 bg-green-50 text-green-800`}>
          <p className="font-semibold">Cancela aberta. Boa viagem!</p>
          <p>
            Ticket <span className="font-mono">{shortId(s.id)}</span>
            {s.license_plate && (
              <>
                {" "}· Placa <span className="font-mono">{s.license_plate}</span>
              </>
            )}
            {s.exited_at && <> · Saída {formatDateTime(s.exited_at)}</>}
          </p>
        </div>
      );
    }
    case "payment_pending":
      return (
        <div role="alert" className={`${box} border-red-300 bg-red-50 text-red-800`}>
          <p className="font-semibold">Pagamento não localizado.</p>
          <p>Pague no caixa antes de sair.</p>
        </div>
      );
    case "already_exited":
      return (
        <div role="alert" className={`${box} border-amber-300 bg-amber-50 text-amber-800`}>
          <p className="font-semibold">Este veículo já saiu.</p>
          <p>A cancela já foi aberta para este ticket.</p>
        </div>
      );
    case "plate_unreadable":
      return (
        <div role="alert" className={`${box} border-amber-300 bg-amber-50 text-amber-800`}>
          <p className="font-semibold">Não foi possível ler a placa pela foto.</p>
          <p>Digite o número do ticket de papel abaixo para liberar a cancela.</p>
        </div>
      );
    case "not_found":
      return (
        <div role="alert" className={`${box} border-amber-300 bg-amber-50 text-amber-800`}>
          {outcome.mode === "photo" ? (
            <>
              <p className="font-semibold">Placa não reconhecida no pátio.</p>
              <p>Digite o número do ticket de papel abaixo para liberar a cancela.</p>
            </>
          ) : (
            <>
              <p className="font-semibold">Ticket não encontrado.</p>
              <p>Confira o número impresso no ticket.</p>
            </>
          )}
        </div>
      );
    case "error":
      return (
        <div role="alert" className={`${box} border-red-300 bg-red-50 text-red-800`}>
          {outcome.message}
        </div>
      );
  }
}
