"use server";
import { revalidatePath } from "next/cache";
import { z } from "zod";
import { db } from "@/lib/db";
import { ErroDeNegocio } from "@/lib/erros";
import { arquivarGravacaoDaSessao, resumoDaBusca } from "@/lib/gravacao-da-sessao";
import { exigirAcessoCompleto } from "@/lib/permissoes";
import { exigirAcessoAoAto } from "@/lib/sessao";
import { explicarFalhaDoZoom, videoconferenciaAtiva } from "@/lib/zoom";

export type EstadoDaBusca = { erro?: string; aviso?: string };

const pedido = z.object({ atoId: z.string().min(1, "Procedimento não informado.") });

/**
 * Traz do Zoom a gravação da sessão (pedido do cliente em 12/2026). O normal é
 * ela chegar sozinha pelo aviso do Zoom; o botão cobre o aviso que não veio,
 * a falha no meio e as sessões gravadas antes de a integração existir.
 *
 * Consulta a última ocorrência da reunião do procedimento. Sessão redesignada
 * usa a mesma sala: a gravação da sessão anterior só chega pelo aviso.
 */
export async function buscarGravacaoDaSessao(
  _anterior: EstadoDaBusca,
  entrada: FormData
): Promise<EstadoDaBusca> {
  const analise = pedido.safeParse({ atoId: entrada.get("atoId") });
  if (!analise.success) return { erro: analise.error.issues[0]?.message ?? "Dados inválidos." };

  // gravação é da sessão: só quem conduz a sessão (como a ata e o termo)
  const usuario = await exigirAcessoCompleto();
  const { atoId } = analise.data;

  try {
    await exigirAcessoAoAto(atoId, db);
    if (!videoconferenciaAtiva()) {
      throw new ErroDeNegocio("A integração com o Zoom não está configurada neste ambiente.");
    }
    const ato = await db.ato.findUnique({ where: { id: atoId }, select: { idReuniao: true } });
    if (!ato?.idReuniao) {
      throw new ErroDeNegocio("Este procedimento não tem sala no Zoom: não há gravação a buscar.");
    }

    const resultado = await arquivarGravacaoDaSessao({
      atoId,
      reuniao: ato.idReuniao,
      usuarioId: usuario.id,
      origem: "botão Buscar gravação no Zoom",
    });
    revalidatePath(`/atos/${atoId}`);
    return { aviso: resumoDaBusca(resultado) };
  } catch (erro) {
    if (erro instanceof ErroDeNegocio) return { erro: erro.message };
    console.error("[zoom] falha ao buscar a gravação", atoId, erro);
    return { erro: explicarFalhaDoZoom(erro) };
  }
}
