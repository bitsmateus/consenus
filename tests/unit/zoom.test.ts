import { createHmac } from "node:crypto";
import { describe, expect, it, vi } from "vitest";
import { nomeDoArquivoDaSessao } from "@/lib/gravacao-da-sessao";
import {
  assinaturaDoAvisoConfere,
  caminhoDaReuniao,
  criarReuniao,
  gravacaoAutomatica,
  instanteParaZoom,
  interpretarGravacoes,
  lerAvisoDoZoom,
  remarcarReuniao,
  respostaAoDesafio,
  topicoDaReuniao,
  videoconferenciaAtiva,
} from "@/lib/zoom";

describe("agendamento no Zoom", () => {
  it("manda hora de parede em São Paulo, sem sufixo de fuso", () => {
    // 12/09/2026 às 14:00 em São Paulo é 17:00 UTC
    const quando = new Date("2026-09-12T17:00:00Z");
    expect(instanteParaZoom(quando)).toBe("2026-09-12T14:00:00");
  });

  it("não muda o dia quando a conversão atravessa a meia-noite UTC", () => {
    // 01:00 UTC do dia 13 ainda é dia 12, às 22:00, em São Paulo
    const quando = new Date("2026-09-13T01:00:00Z");
    expect(instanteParaZoom(quando)).toBe("2026-09-12T22:00:00");
  });

  it("o assunto identifica o procedimento sem expor nome de parte", () => {
    const topico = topicoDaReuniao("2026.0007");
    expect(topico).toContain("2026.0007");
    expect(topico).toContain("Sessão Privada de Conciliação");
  });

  it("a integração fica desligada quando falta qualquer credencial", () => {
    const guardado = {
      conta: process.env.ZOOM_ACCOUNT_ID,
      cliente: process.env.ZOOM_CLIENT_ID,
      segredo: process.env.ZOOM_CLIENT_SECRET,
    };
    try {
      process.env.ZOOM_ACCOUNT_ID = "conta";
      process.env.ZOOM_CLIENT_ID = "cliente";
      delete process.env.ZOOM_CLIENT_SECRET;
      expect(videoconferenciaAtiva()).toBe(false);

      process.env.ZOOM_CLIENT_SECRET = "segredo";
      expect(videoconferenciaAtiva()).toBe(true);
    } finally {
      process.env.ZOOM_ACCOUNT_ID = guardado.conta;
      process.env.ZOOM_CLIENT_ID = guardado.cliente;
      process.env.ZOOM_CLIENT_SECRET = guardado.segredo;
    }
  });
});

// ------------------------------------------ gravação da sessão (12/2026)

describe("gravação da sessão no Zoom", () => {
  const arquivo = (extra: Record<string, unknown>) => ({
    id: `arq-${Math.random()}`,
    status: "completed",
    download_url: "https://us06web.zoom.us/rec/download/x",
    recording_start: "2026-12-16T17:00:00Z",
    ...extra,
  });

  it("escolhe um vídeo só (a visão de quem fala), o chat e a transcrição; deixa o resto no Zoom", () => {
    const g = interpretarGravacoes({
      uuid: "abc==",
      id: 81234567890,
      start_time: "2026-12-16T17:00:00Z",
      recording_files: [
        arquivo({ id: "galeria", file_type: "MP4", recording_type: "gallery_view", file_extension: "MP4" }),
        arquivo({ id: "falante", file_type: "MP4", recording_type: "active_speaker", file_extension: "MP4" }),
        arquivo({ id: "audio", file_type: "M4A", recording_type: "audio_only" }),
        arquivo({ id: "chat", file_type: "CHAT", recording_type: "chat_file", file_extension: "TXT" }),
        arquivo({ id: "transc", file_type: "TRANSCRIPT", recording_type: "audio_transcript", file_extension: "VTT" }),
        arquivo({ id: "resumo", file_type: "SUMMARY", recording_type: "summary" }),
        { file_type: "TIMELINE", download_url: "https://zoom.us/t" },
      ],
    });
    expect(g.idReuniao).toBe("81234567890");
    expect(g.processando).toBe(false);
    expect(g.arquivos.map((a) => [a.id, a.tipo, a.extensao])).toEqual([
      ["falante", "GRAVACAO", "mp4"],
      ["chat", "CONVERSA", "txt"],
      ["transc", "TRANSCRICAO", "vtt"],
    ]);
  });

  it("gravação pausada e retomada: guarda todos os trechos da mesma visão, em ordem", () => {
    const g = interpretarGravacoes({
      recording_files: [
        arquivo({ id: "b", file_type: "MP4", recording_type: "active_speaker", recording_start: "2026-12-16T17:06:00Z" }),
        arquivo({ id: "a", file_type: "MP4", recording_type: "active_speaker", recording_start: "2026-12-16T17:00:00Z" }),
      ],
    });
    expect(g.arquivos.map((a) => a.id)).toEqual(["a", "b"]);
  });

  it("arquivo ainda processando não entra, e a gravação fica marcada para buscar depois", () => {
    const g = interpretarGravacoes({
      recording_files: [
        arquivo({ id: "v", file_type: "MP4", recording_type: "active_speaker" }),
        arquivo({ id: "t", file_type: "TRANSCRIPT", status: "processing" }),
      ],
    });
    expect(g.processando).toBe(true);
    expect(g.arquivos.map((a) => a.id)).toEqual(["v"]);
  });

  it("UUID com barra é codificado duas vezes; número da reunião, uma", () => {
    expect(caminhoDaReuniao("81234567890")).toBe("81234567890");
    expect(caminhoDaReuniao("abc+def==")).toBe("abc%2Bdef%3D%3D");
    expect(caminhoDaReuniao("/ajXp112QmuoKj4854875==")).toBe("%252FajXp112QmuoKj4854875%253D%253D");
    expect(caminhoDaReuniao("aj//Xp==")).toBe("aj%252F%252FXp%253D%253D");
  });

  it("gravação automática só com ZOOM_GRAVACAO_AUTOMATICA ligada", () => {
    expect(gravacaoAutomatica(undefined)).toBe(false);
    expect(gravacaoAutomatica("")).toBe(false);
    expect(gravacaoAutomatica("0")).toBe(false);
    expect(gravacaoAutomatica("1")).toBe(true);
    expect(gravacaoAutomatica("sim")).toBe(true);
  });
});

describe("aviso (webhook) do Zoom", () => {
  const segredo = "segredo-do-zoom";
  const agora = Date.UTC(2026, 11, 16, 17, 0, 0);
  const carimbo = String(Math.floor(agora / 1000));
  const corpo = '{"event":"recording.completed","payload":{"object":{"id":81234567890,"uuid":"abc=="}}}';
  const assinar = (c: string, t: string) =>
    `v0=${createHmac("sha256", segredo).update(`v0:${t}:${c}`).digest("hex")}`;

  it("aceita a assinatura certa, sobre o corpo exato e o carimbo", () => {
    expect(
      assinaturaDoAvisoConfere({ corpo, carimbo, assinatura: assinar(corpo, carimbo), segredo, agora })
    ).toBe(true);
  });

  it("recusa corpo alterado, segredo errado, carimbo velho e cabeçalho ausente", () => {
    const assinatura = assinar(corpo, carimbo);
    expect(assinaturaDoAvisoConfere({ corpo: corpo.replace("8123", "9999"), carimbo, assinatura, segredo, agora })).toBe(false);
    expect(assinaturaDoAvisoConfere({ corpo, carimbo, assinatura, segredo: "outro", agora })).toBe(false);
    expect(
      assinaturaDoAvisoConfere({ corpo, carimbo, assinatura, segredo, agora: agora + 6 * 60_000 })
    ).toBe(false);
    expect(assinaturaDoAvisoConfere({ corpo, carimbo: null, assinatura, segredo, agora })).toBe(false);
    expect(assinaturaDoAvisoConfere({ corpo, carimbo, assinatura: null, segredo, agora })).toBe(false);
    expect(assinaturaDoAvisoConfere({ corpo, carimbo, assinatura, segredo: "", agora })).toBe(false);
  });

  it("responde o desafio de validação do endereço com o HMAC do plainToken", () => {
    expect(respostaAoDesafio("qgg8vlvZRS6UYooatFL8Aw", segredo)).toEqual({
      plainToken: "qgg8vlvZRS6UYooatFL8Aw",
      encryptedToken: createHmac("sha256", segredo).update("qgg8vlvZRS6UYooatFL8Aw").digest("hex"),
    });
  });

  it("do aviso só lê o evento e a reunião", () => {
    expect(lerAvisoDoZoom(JSON.parse(corpo))).toEqual({ tipo: "gravacao", idReuniao: "81234567890", uuid: "abc==" });
    expect(
      lerAvisoDoZoom({ event: "recording.transcript_completed", payload: { object: { id: "1", uuid: "u" } } })
    ).toEqual({ tipo: "gravacao", idReuniao: "1", uuid: "u" });
    expect(lerAvisoDoZoom({ event: "endpoint.url_validation", payload: { plainToken: "p" } })).toEqual({
      tipo: "desafio",
      plainToken: "p",
    });
    expect(lerAvisoDoZoom({ event: "meeting.started", payload: {} })).toEqual({ tipo: "outro", evento: "meeting.started" });
    expect(lerAvisoDoZoom({ event: "recording.completed", payload: { object: {} } })).toBeNull();
    expect(lerAvisoDoZoom("texto")).toBeNull();
  });
});

describe("nome do arquivo da sessão", () => {
  it("leva o número do procedimento e a hora de São Paulo, sem nome de parte", () => {
    expect(
      nomeDoArquivoDaSessao(
        "2026.0142",
        { tipo: "GRAVACAO", extensao: "mp4", inicio: new Date("2026-12-16T17:05:00Z") },
        null
      )
    ).toBe("2026.0142-gravacao-2026-12-16-1405.mp4");
    expect(
      nomeDoArquivoDaSessao("2026.0142", { tipo: "CONVERSA", extensao: "TXT", inicio: null }, null)
    ).toBe("2026.0142-conversa.txt");
  });
});

describe("gravação automática na sala do Zoom", () => {
  async function corpoEnviado(gravacao: string | undefined, fazer: () => Promise<unknown>) {
    const guardado = { ...process.env };
    const corpos: { url: string; corpo: Record<string, unknown> }[] = [];
    vi.stubGlobal(
      "fetch",
      vi.fn(async (url: string, init?: RequestInit) => {
        if (String(url).startsWith("https://zoom.us/oauth/token")) {
          return new Response(JSON.stringify({ access_token: "t" }));
        }
        corpos.push({ url: String(url), corpo: JSON.parse(String(init?.body ?? "{}")) });
        return new Response(JSON.stringify({ id: 81234567890, join_url: "https://zoom.us/j/1", password: "x" }));
      })
    );
    Object.assign(process.env, { ZOOM_ACCOUNT_ID: "c", ZOOM_CLIENT_ID: "i", ZOOM_CLIENT_SECRET: "s" });
    if (gravacao === undefined) delete process.env.ZOOM_GRAVACAO_AUTOMATICA;
    else process.env.ZOOM_GRAVACAO_AUTOMATICA = gravacao;
    try {
      await fazer();
    } finally {
      vi.unstubAllGlobals();
      for (const chave of Object.keys(process.env)) if (!(chave in guardado)) delete process.env[chave];
      Object.assign(process.env, guardado);
    }
    return corpos[0]!.corpo;
  }

  const criar = () => criarReuniao({ numeroDoAto: "2026.0001", quando: new Date("2026-12-16T17:00:00Z"), duracaoMinutos: 10 });

  it("desligada por padrão: a sala nasce sem gravar, com sala de espera", async () => {
    const corpo = await corpoEnviado(undefined, criar);
    expect(corpo.settings).toMatchObject({ auto_recording: "none", waiting_room: true });
  });

  it("ligada: a sala grava na nuvem, e a remarcação também liga", async () => {
    expect((await corpoEnviado("1", criar)).settings).toMatchObject({ auto_recording: "cloud" });
    const remarcada = await corpoEnviado("1", () =>
      remarcarReuniao({ idReuniao: "81234567890", quando: new Date("2026-12-17T17:00:00Z"), duracaoMinutos: 10 })
    );
    expect(remarcada.settings).toEqual({ auto_recording: "cloud" });
  });
});
