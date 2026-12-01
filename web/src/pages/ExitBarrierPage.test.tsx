import { render, screen } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { ApiError, exitByPhoto, exitByTicket, listSessions } from "../services/api";
import type { Session } from "../types/api";
import ExitBarrierPage from "./ExitBarrierPage";

vi.mock("../services/api", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../services/api")>()),
  exitByPhoto: vi.fn(),
  exitByTicket: vi.fn(),
  listSessions: vi.fn(),
}));

const mockedExitByPhoto = vi.mocked(exitByPhoto);
const mockedExitByTicket = vi.mocked(exitByTicket);
const mockedListSessions = vi.mocked(listSessions);

const ticketId = "9f2c4e1a00000000000000000000beef";
const exited: Session = {
  id: ticketId,
  license_plate: "ABC1D23",
  status: "EXITED",
  plate_status: "READ",
  s3_photo_key: "photos/x.jpg",
  entered_at: "2026-11-17T10:00:00Z",
  paid_at: "2026-11-17T11:00:00Z",
  exited_at: "2026-11-17T11:05:00Z",
};

beforeEach(() => {
  vi.stubGlobal("URL", {
    ...URL,
    createObjectURL: vi.fn(() => "blob:preview"),
    revokeObjectURL: vi.fn(),
  });
});

afterEach(() => {
  vi.resetAllMocks();
  vi.unstubAllGlobals();
});

function setup() {
  const user = userEvent.setup();
  render(<ExitBarrierPage />);
  return { user };
}

function fakePhoto(name = "carro.jpg", type = "image/jpeg") {
  return new File(["fake-image"], name, { type });
}

async function uploadAndSubmit(user: ReturnType<typeof userEvent.setup>, file = fakePhoto()) {
  await user.upload(screen.getByLabelText("Foto frontal do veículo"), file);
  await user.click(screen.getByRole("button", { name: "Ler placa" }));
  return file;
}

describe("ExitBarrierPage", () => {
  it("começa com a cancela fechada e o campo de foto", () => {
    setup();
    expect(screen.getByRole("heading", { level: 1, name: "Cancela de Saída" })).toBeInTheDocument();
    expect(screen.getByText("CANCELA FECHADA")).toBeInTheDocument();
    expect(screen.getByLabelText("Foto frontal do veículo")).toBeInTheDocument();
  });

  it("abre a cancela quando a foto pertence a um carro pago", async () => {
    mockedExitByPhoto.mockResolvedValue(exited);
    const { user } = setup();

    const photo = await uploadAndSubmit(user);

    expect(mockedExitByPhoto).toHaveBeenCalledWith(photo);
    expect(await screen.findByText("Cancela aberta. Boa viagem!")).toBeInTheDocument();
    expect(screen.getByText("CANCELA ABERTA")).toBeInTheDocument();
    expect(screen.getByRole("status")).toHaveTextContent("9f2c4e1a");
  });

  it("manda pagar no caixa quando o carro não pagou", async () => {
    mockedExitByPhoto.mockRejectedValue(new ApiError(409, "payment pending", "payment_pending"));
    const { user } = setup();

    await uploadAndSubmit(user);

    expect(await screen.findByText("Pagamento não localizado.")).toBeInTheDocument();
    expect(screen.getByText("Pague no caixa antes de sair.")).toBeInTheDocument();
    expect(screen.getByText("CANCELA FECHADA")).toBeInTheDocument();
  });

  it("avisa que o veículo já saiu", async () => {
    mockedExitByTicket.mockRejectedValue(new ApiError(409, "already exited", "already_exited"));
    const { user } = setup();

    await user.click(screen.getByRole("button", { name: "Digitar o ticket de papel" }));
    await user.type(screen.getByLabelText("Número do ticket"), ticketId);
    await user.click(screen.getByRole("button", { name: "Validar ticket" }));

    expect(await screen.findByText("Este veículo já saiu.")).toBeInTheDocument();
    expect(mockedListSessions).not.toHaveBeenCalled();
  });

  it("quando o OCR não lê a placa, abre o campo do ticket para liberar a cancela", async () => {
    mockedExitByPhoto.mockRejectedValue(new ApiError(422, "unreadable", "plate_unreadable"));
    mockedListSessions.mockResolvedValue([{ ...exited, status: "PAID", exited_at: undefined }]);
    mockedExitByTicket.mockResolvedValue({ ...exited, license_plate: undefined, plate_status: "UNREADABLE" });
    const { user } = setup();

    await uploadAndSubmit(user);
    expect(await screen.findByText("Não foi possível ler a placa pela foto.")).toBeInTheDocument();
    // Campo do ticket já aparece aberto automaticamente para o motorista digitar.
    await user.type(screen.getByLabelText("Número do ticket"), "9F2C4E1A");
    await user.click(screen.getByRole("button", { name: "Validar ticket" }));

    expect(mockedExitByTicket).toHaveBeenCalledWith(ticketId);
    expect(await screen.findByText("Cancela aberta. Boa viagem!")).toBeInTheDocument();
  });

  it("ticket desconhecido não chama a cancela", async () => {
    mockedListSessions.mockResolvedValue([exited]);
    const { user } = setup();

    await user.click(screen.getByRole("button", { name: "Digitar o ticket de papel" }));
    await user.type(screen.getByLabelText("Número do ticket"), "00000000");
    await user.click(screen.getByRole("button", { name: "Validar ticket" }));

    expect(await screen.findByText("Ticket não encontrado.")).toBeInTheDocument();
    expect(mockedExitByTicket).not.toHaveBeenCalled();
  });

  it("quando a placa não é encontrada no pátio, abre o campo do ticket automaticamente", async () => {
    mockedExitByPhoto.mockRejectedValue(new ApiError(404, "not found", "plate_not_found"));
    const { user } = setup();

    await uploadAndSubmit(user);

    expect(await screen.findByText("Placa não reconhecida no pátio.")).toBeInTheDocument();
    expect(screen.getByLabelText("Número do ticket")).toBeInTheDocument();
  });
});
