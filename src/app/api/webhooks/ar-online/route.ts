/**
 * Recebe os avisos de status da AR Online sobre a Carta-Convite.
 *
 * Como o da D4Sign, é rota sem sessão de usuário — quem chama é o servidor
 * deles. E vale aqui o mesmo princípio, que é o que de fato segura a porta:
 * **nada do que chega no aviso vira conteúdo**. O aviso é só um gatilho. O
 * laudo é buscado na API da AR Online, autenticado, pelo protocolo que já
 * estava gravado aqui. Aviso forjado, na pior das hipóteses, faz o sistema
 * reconferir algo que já é dele.
 *
 * A autenticação é fraca por desenho da AR Online: um valor fixo no header
 * `Authorization`, combinado com o suporte deles. Não há assinatura do corpo,
 * então o valor não prova nada sobre a mensagem — só barra chamada aleatória.
 *
 * Responder 5xx em falha técnica é proposital: erro devolvido faz a AR Online
 * reenviar. Responder 2xx escondendo o problema perderia o aviso para sempre.
 * O timeout deles é de 15 segundos.
 */
import { NextResponse } from "next/server";
import { TipoEvento } from "@prisma/client";
import { avisoAutentico, statusIndicaEntrega } from "@/lib/ar-online";
import { confirmarEntrega } from "@/lib/ciencia-do-solicitante";
import { db } from "@/lib/db";
import { interpretarDataDaArOnline } from "@/lib/prazos";
import { arquivarProvaDeEntrega } from "@/lib/prova-de-entrega";

/**
 * O aviso vem em duas versões; as duas trazem o id e uma descrição de status.
 * A data de entrega vem solta na v1 e dentro de `payload` na v2.
 */
type Aviso = {
  notificationID?: string;
  channel?: string;
  description?: string;
  status?: string;
  dateDelivery?: string;
  statusTimestamp?: string;
  payload?: { dateDelivery?: string; description?: string };
};

export async function POST(requisicao: Request) {
  if (!avisoAutentico(requisicao.headers.get("authorization"))) {
    console.warn("[ar-online] webhook recusado: Authorization não confere");
    return NextResponse.json({ erro: "não autorizado" }, { status: 404 });
  }

  let aviso: Aviso;
  try {
    aviso = (await requisicao.json()) as Aviso;
  } catch {
    return NextResponse.json({ erro: "corpo ilegível" }, { status: 400 });
  }

  const protocolo = aviso.notificationID;
  if (!protocolo) return NextResponse.json({ erro: "sem notificationID" }, { status: 400 });

  const envio = await db.envio.findUnique({
    where: { protocoloExterno: protocolo },
    select: {
      id: true,
      atoId: true,
      comprovanteId: true,
      protocoloExterno: true,
      canaisExternos: true,
    },
  });

  // protocolo desconhecido não é erro nosso: a conta da AR Online pode ser
  // usada por outros sistemas do cliente. Aceitar evita reenvio eterno.
  if (!envio) {
    console.info("[ar-online] aviso de protocolo desconhecido:", protocolo);
    return NextResponse.json({ ok: true });
  }

  const descricao = aviso.status ?? aviso.description ?? aviso.payload?.description ?? null;
  const entregue = statusIndicaEntrega(descricao);

  await db.envio.update({
    where: { id: envio.id },
    data: { statusExterno: descricao },
  });

  // Entregue: grava a data de entrega informada pela AR Online e, na carta ao
  // Solicitante, a ciência e o novo prazo (decisão do cliente em 12/2026).
  // Sem data legível no aviso, vale a hora em que o aviso chegou.
  if (entregue) {
    const recebidoEm =
      interpretarDataDaArOnline(aviso.dateDelivery ?? aviso.payload?.dateDelivery) ??
      interpretarDataDaArOnline(aviso.statusTimestamp) ??
      new Date();
    await confirmarEntrega({ envioId: envio.id, recebidoEm, usuarioId: null });
  }

  await db.eventoAto.create({
    data: {
      atoId: envio.atoId,
      tipo: TipoEvento.OBSERVACAO,
      descricao: `AR digital: ${descricao ?? "status atualizado"}${
        aviso.channel ? ` (${aviso.channel})` : ""
      }.`,
    },
  });

  // Entregue e ainda sem prova arquivada: busca na API e guarda no
  // procedimento — o laudo, se houve e-mail; o comprovante, se foi só WhatsApp.
  if (entregue && !envio.comprovanteId) {
    try {
      const resultado = await arquivarProvaDeEntrega(
        { ...envio, protocoloExterno: protocolo },
        null
      );
      if (resultado === "indisponivel") {
        // o comprovante só sai no status final; 5xx faz a AR Online reenviar
        // o aviso mais tarde (15 min, 1 h, 3 h), e aí ele já está pronto
        return NextResponse.json({ erro: "comprovante ainda não liberado" }, { status: 503 });
      }
    } catch (erro) {
      console.error("[ar-online] falha ao arquivar a prova de entrega", protocolo, erro);
      // 5xx: a AR Online reenvia e a prova acaba arquivada sozinha
      return NextResponse.json({ erro: "falha ao arquivar a prova de entrega" }, { status: 502 });
    }
  }

  return NextResponse.json({ ok: true });
}
