"use client";

import { useActionState } from "react";
import { buscarGravacaoDaSessao, type EstadoDaBusca } from "@/acoes/gravacao";
import { Botao } from "@/components/ui/botao";

export type ArquivoDaSessao = {
  id: string;
  rotulo: string;
  detalhe: string;
};

/**
 * Gravação da Sessão Privada de Conciliação, trazida do Zoom (pedido do
 * cliente em 12/2026): o vídeo, o chat e a transcrição, ligados ao
 * procedimento e à Ata. Chega sozinha pelo aviso do Zoom; o botão busca de
 * novo quando o aviso não veio.
 *
 * Só a equipe vê. Liberar para as partes depende de decisão do cliente.
 */
export function GravacaoDaSessao({
  atoId,
  arquivos,
  podeBuscar,
}: {
  atoId: string;
  arquivos: ArquivoDaSessao[];
  podeBuscar: boolean;
}) {
  const [estado, acao, pendente] = useActionState<EstadoDaBusca, FormData>(buscarGravacaoDaSessao, {});

  return (
    <div className="rounded-lg border border-carvao-100 bg-white p-4">
      <h2 className="mb-3 text-xs font-semibold uppercase tracking-wide text-carvao-500">
        Gravação da sessão
      </h2>

      {arquivos.length === 0 ? (
        <p className="text-[11px] leading-relaxed text-carvao-500">
          Nenhum arquivo da sessão no repositório. Quando a sessão é gravada na nuvem do Zoom, o
          vídeo, a conversa (chat) e a transcrição chegam aqui sozinhos, depois que o Zoom termina de
          processar.
        </p>
      ) : (
        <ul className="space-y-2">
          {arquivos.map((a) => (
            <li key={a.id} className="flex items-center justify-between gap-2">
              <div className="min-w-0">
                <p className="text-xs text-carvao-700">{a.rotulo}</p>
                <p className="truncate text-[11px] text-carvao-300">{a.detalhe}</p>
              </div>
              <a
                href={`/api/documentos/${a.id}/download`}
                className="shrink-0 rounded-md border border-carvao-100 px-3 py-1.5 text-[11px] font-medium text-grafite-700 hover:border-dourado-600"
              >
                Baixar
              </a>
            </li>
          ))}
        </ul>
      )}

      {podeBuscar && (
        <form action={acao} className="mt-3 border-t border-carvao-100 pt-3">
          <input type="hidden" name="atoId" value={atoId} />
          {estado.erro && (
            <p role="alert" className="mb-2 rounded-md bg-erro-bg px-3 py-2 text-xs text-erro">
              {estado.erro}
            </p>
          )}
          {estado.aviso && <p className="mb-2 text-xs text-sucesso">{estado.aviso}</p>}
          <Botao type="submit" variante="secundario" disabled={pendente}>
            {pendente ? "Buscando…" : "Buscar gravação no Zoom"}
          </Botao>
        </form>
      )}

      <p className="mt-3 text-[11px] leading-relaxed text-carvao-300">
        Visível só para a equipe da câmara.
      </p>
    </div>
  );
}
