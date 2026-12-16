/**
 * Recebe os avisos do Zoom: a validação do endereço e o fim do processamento
 * da gravação em nuvem de uma sessão (pedido do cliente em 12/2026).
 *
 * Rota sem sessão de usuário — quem chama é o servidor do Zoom. Diferente da
 * ZapSign, o aviso do Zoom É assinado: HMAC-SHA256 com o segredo do webhook
 * (ZOOM_WEBHOOK_SECRET_TOKEN) e carimbo de tempo, conferidos antes de tudo.
 * Mesmo assim, do corpo só se lê QUAL reunião: os arquivos vêm da API, com a
 * chave da câmara, e só da reunião que é deste procedimento.
 *
 * O Zoom exige resposta em 3 segundos, e baixar um vídeo leva mais que isso.
 * Por isso a resposta sai na hora e o arquivamento roda depois (`after`). Se
 * falhar, vira evento na linha do tempo, e o botão "Buscar gravação no Zoom"
 * da tela do procedimento completa.
 */
import { after, NextResponse } from "next/server";
import { TipoEvento } from "@prisma/client";
import { db } from "@/lib/db";
import { arquivarGravacaoDaSessao } from "@/lib/gravacao-da-sessao";
import {
  assinaturaDoAvisoConfere,
  avisosDoZoomAtivos,
  explicarFalhaDoZoom,
  lerAvisoDoZoom,
  respostaAoDesafio,
} from "@/lib/zoom";

export async function POST(requisicao: Request) {
  if (!avisosDoZoomAtivos()) {
    return NextResponse.json({ erro: "não configurado" }, { status: 404 });
  }

  // o corpo como chegou: é sobre ele que a assinatura foi calculada
  const corpo = await requisicao.text();
  const confere = assinaturaDoAvisoConfere({
    corpo,
    carimbo: requisicao.headers.get("x-zm-request-timestamp"),
    assinatura: requisicao.headers.get("x-zm-signature"),
  });
  if (!confere) {
    console.warn("[zoom] aviso recusado: assinatura ou carimbo de tempo não conferem");
    return NextResponse.json({ erro: "não autorizado" }, { status: 401 });
  }

  let dados: unknown;
  try {
    dados = JSON.parse(corpo);
  } catch {
    return NextResponse.json({ erro: "corpo ilegível" }, { status: 400 });
  }

  const aviso = lerAvisoDoZoom(dados);
  if (!aviso) return NextResponse.json({ erro: "aviso incompleto" }, { status: 400 });

  if (aviso.tipo === "desafio") {
    return NextResponse.json(respostaAoDesafio(aviso.plainToken));
  }
  if (aviso.tipo === "outro") {
    // evento que não interessa (a conta do Zoom pode ter outros assinados)
    return NextResponse.json({ ok: true, ignorado: aviso.evento });
  }

  const ato = await db.ato.findFirst({
    where: { idReuniao: aviso.idReuniao },
    select: { id: true },
  });
  // reunião que não é de procedimento nenhum (a conta da câmara tem outras)
  if (!ato) return NextResponse.json({ ok: true, desconhecido: true });

  after(async () => {
    try {
      await arquivarGravacaoDaSessao({
        atoId: ato.id,
        reuniao: aviso.uuid || aviso.idReuniao,
        usuarioId: null,
        origem: "webhook Zoom",
      });
    } catch (erro) {
      console.error("[zoom] falha ao arquivar a gravação", ato.id, erro);
      await db.eventoAto
        .create({
          data: {
            atoId: ato.id,
            tipo: TipoEvento.OBSERVACAO,
            descricao: `A gravação da sessão não foi trazida do Zoom: ${explicarFalhaDoZoom(erro)} Use o botão "Buscar gravação no Zoom".`,
          },
        })
        .catch((e: unknown) => console.error("[zoom] falha ao registrar o evento", ato.id, e));
    }
  });

  return NextResponse.json({ ok: true });
}
