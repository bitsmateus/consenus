"use client";

import { useActionState } from "react";
import { StatusAssinatura } from "@prisma/client";
import {
  enviarParaAssinatura,
  gerarComprovantesDaAssinaturaDoDocumento,
  reenviarPelaZapSign,
  type EstadoDeFormulario,
} from "@/acoes/assinaturas";
import { Botao } from "@/components/ui/botao";
import { Etiqueta } from "@/components/ui/etiqueta";
import type { TomDeStatus } from "@/lib/formato";

export type AssinaturaDoDocumento = {
  status: StatusAssinatura;
  totalSignatarios: number;
  jaAssinaram: number;
  temAssinado: boolean;
  ultimoErro: string | null;
  /** pendente na D4Sign, com a ZapSign já ligada: o servidor decide (page.tsx) */
  podeReenviarPelaZapSign: boolean;
  /** só nas assinaturas pela ZapSign (pedido do cliente em 12/2026) */
  comprovantes: ComprovantesDaAssinatura | null;
};

export type ComprovantesDaAssinatura = {
  assinadoId: string | null;
  historicoId: string | null;
  /** o assinado, o histórico e a página de validação num PDF só */
  documentoUnicoId: string | null;
  /** null = ainda não validado */
  validacao: { valida: boolean; resumo: string } | null;
  /** a ZapSign está configurada: dá para gerar o que falta */
  podeGerar: boolean;
};

const ROTULO: Record<StatusAssinatura, string> = {
  AGUARDANDO: "Aguardando assinaturas",
  PARCIAL: "Assinaturas em andamento",
  CONCLUIDA: "Assinado — recebendo o arquivo",
  ARQUIVADA: "Assinado e arquivado",
  CANCELADA: "Assinatura cancelada",
  FALHOU: "Falha ao receber o assinado",
};

const TOM: Record<StatusAssinatura, TomDeStatus> = {
  AGUARDANDO: "andamento",
  PARCIAL: "andamento",
  CONCLUIDA: "andamento",
  ARQUIVADA: "sucesso",
  CANCELADA: "atencao",
  FALHOU: "encerrado",
};

/**
 * Situação da assinatura eletrônica de um documento, e o botão de envio.
 *
 * Só aparece para a equipe e só quando a integração está ligada. Sem ela, o
 * operador segue coletando assinatura pelo caminho de sempre e anexando o
 * assinado à mão — nada aqui é passo obrigatório do fluxo.
 */
export function Assinatura({
  documentoId,
  assinatura,
}: {
  documentoId: string;
  assinatura: AssinaturaDoDocumento | null;
}) {
  const [estado, acao, pendente] = useActionState<EstadoDeFormulario, FormData>(
    enviarParaAssinatura,
    {}
  );

  if (assinatura) {
    return (
      <div className="mt-3 border-t border-carvao-100 pt-3">
        <div className="flex flex-wrap items-center gap-2">
          <Etiqueta tom={TOM[assinatura.status]}>{ROTULO[assinatura.status]}</Etiqueta>
          <span className="tabular text-[11px] text-carvao-300">
            {assinatura.jaAssinaram} de {assinatura.totalSignatarios} assinaram
          </span>
        </div>
        {assinatura.status === "FALHOU" && (
          <p className="mt-1.5 text-[11px] text-erro">
            Não conseguimos trazer o arquivo assinado. A plataforma de assinatura avisa de novo
            sozinha; se não resolver, baixe pelo painel dela e anexe aqui.
          </p>
        )}
        {assinatura.status === "ARQUIVADA" && !assinatura.temAssinado && (
          <p className="mt-1.5 text-[11px] text-carvao-300">Arquivo assinado indisponível.</p>
        )}
        {assinatura.podeReenviarPelaZapSign && <ReenviarPelaZapSign documentoId={documentoId} />}
        {assinatura.status === "ARQUIVADA" && assinatura.comprovantes && (
          <Comprovantes documentoId={documentoId} comprovantes={assinatura.comprovantes} />
        )}
      </div>
    );
  }

  return (
    <form action={acao} className="mt-3 border-t border-carvao-100 pt-3">
      <input type="hidden" name="documentoId" value={documentoId} />

      {estado.erro && (
        <p role="alert" className="mb-2 rounded-md bg-erro-bg px-3 py-2 text-xs text-erro">
          {estado.erro}
        </p>
      )}
      {estado.aviso && <p className="mb-2 text-xs text-sucesso">{estado.aviso}</p>}

      <div className="flex flex-wrap items-center gap-2">
        <Botao type="submit" variante="secundario" disabled={pendente}>
          {pendente ? "Enviando…" : "Enviar para assinatura"}
        </Botao>
        <span className="text-[11px] text-carvao-300">
          Vai para quem compareceu à sessão, mais o conciliador.
        </span>
      </div>
    </form>
  );
}

/**
 * Reenvio pela ZapSign do que ficou pendente na D4Sign. Só aparece com a
 * ZapSign ligada; confirma antes, porque cancela o envio antigo e quem já
 * tinha assinado na D4Sign assina de novo.
 */
function ReenviarPelaZapSign({ documentoId }: { documentoId: string }) {
  const [estado, acao, pendente] = useActionState<EstadoDeFormulario, FormData>(
    reenviarPelaZapSign,
    {}
  );

  return (
    <form
      action={acao}
      className="mt-2"
      onSubmit={(e) => {
        if (
          !window.confirm(
            "Cancelar o envio na D4Sign e reenviar pela ZapSign? Todos os signatários recebem um convite novo, inclusive quem já assinou na D4Sign."
          )
        ) {
          e.preventDefault();
        }
      }}
    >
      <input type="hidden" name="documentoId" value={documentoId} />
      {estado.erro && (
        <p role="alert" className="mb-2 rounded-md bg-erro-bg px-3 py-2 text-xs text-erro">
          {estado.erro}
        </p>
      )}
      {estado.aviso && <p className="mb-2 text-xs text-sucesso">{estado.aviso}</p>}
      <Botao type="submit" variante="secundario" disabled={pendente}>
        {pendente ? "Reenviando…" : "Reenviar pela ZapSign"}
      </Botao>
    </form>
  );
}

const BOTAO_DE_DOWNLOAD =
  "rounded-md border border-carvao-100 px-3 py-1.5 text-[11px] font-medium text-grafite-700 hover:border-dourado-600";

/**
 * O assinado e os comprovantes dele: o PDF único (assinado + histórico da
 * ZapSign + validação), e cada um em separado. O assinado avulso é o que tem
 * a assinatura digital; o único é cópia de consulta.
 */
function Comprovantes({
  documentoId,
  comprovantes,
}: {
  documentoId: string;
  comprovantes: ComprovantesDaAssinatura;
}) {
  const [estado, acao, pendente] = useActionState<EstadoDeFormulario, FormData>(
    gerarComprovantesDaAssinaturaDoDocumento,
    {}
  );
  const { validacao } = comprovantes;

  return (
    <div className="mt-2.5 space-y-2">
      {validacao && (
        <div className="flex flex-wrap items-center gap-2">
          <Etiqueta tom={validacao.valida ? "sucesso" : "atencao"}>
            {validacao.valida ? "Assinatura digital válida" : "Assinatura digital não confirmada"}
          </Etiqueta>
          <span className="text-[11px] leading-relaxed text-carvao-500">{validacao.resumo}</span>
        </div>
      )}

      <div className="flex flex-wrap gap-2">
        {comprovantes.documentoUnicoId && (
          <a
            href={`/api/documentos/${comprovantes.documentoUnicoId}/download`}
            className="rounded-md border border-sucesso bg-sucesso-bg px-3 py-1.5 text-[11px] font-medium text-sucesso hover:border-dourado-600"
          >
            Baixar assinado + comprovantes
          </a>
        )}
        {comprovantes.assinadoId && (
          <a href={`/api/documentos/${comprovantes.assinadoId}/download`} className={BOTAO_DE_DOWNLOAD}>
            Baixar assinado original
          </a>
        )}
        {comprovantes.historicoId && (
          <a href={`/api/documentos/${comprovantes.historicoId}/download`} className={BOTAO_DE_DOWNLOAD}>
            Baixar histórico da ZapSign
          </a>
        )}
      </div>

      {!comprovantes.documentoUnicoId && comprovantes.podeGerar && (
        <form action={acao}>
          <input type="hidden" name="documentoId" value={documentoId} />
          {estado.erro && (
            <p role="alert" className="mb-2 rounded-md bg-erro-bg px-3 py-2 text-xs text-erro">
              {estado.erro}
            </p>
          )}
          {estado.aviso && <p className="mb-2 text-xs text-sucesso">{estado.aviso}</p>}
          <Botao type="submit" variante="secundario" disabled={pendente}>
            {pendente ? "Gerando…" : "Gerar assinado + comprovantes"}
          </Botao>
        </form>
      )}

      <p className="text-[11px] leading-relaxed text-carvao-300">
        A assinatura digital vale no assinado original. O arquivo com os comprovantes é cópia de
        consulta.
      </p>
    </div>
  );
}
