"use client";

import { useActionState } from "react";
import { CanalEnvio, TipoDocumento } from "@prisma/client";
import {
  anexarDocumento,
  buscarProvaDeEntrega,
  gerarDocumentoUnicoDoEnvio,
  registrarEnvio,
  type EstadoDeFormulario,
} from "@/acoes/documentos";
import { Botao } from "@/components/ui/botao";
import { Campo } from "@/components/ui/campo";
import { Selecao } from "@/components/ui/selecao";
import { EXTENSOES_ACEITAS } from "@/lib/mime";

const TIPOS_DE_ANEXO = [
  { valor: TipoDocumento.DOCUMENTO_DA_PARTE, rotulo: "Documento do Interessado" },
  { valor: TipoDocumento.LAUDO_AR, rotulo: "Laudo de AR" },
  { valor: TipoDocumento.COMPROVANTE_ENTREGA, rotulo: "Comprovante de entrega" },
  { valor: TipoDocumento.DOCUMENTO_ASSINADO, rotulo: "Documento assinado" },
  { valor: TipoDocumento.OUTRO, rotulo: "Outro" },
];

export function FormularioDeAnexo({ atoId }: { atoId: string }) {
  const [estado, acao, pendente] = useActionState<EstadoDeFormulario, FormData>(
    anexarDocumento,
    {}
  );

  return (
    <form action={acao} className="rounded-lg border border-carvao-100 bg-white p-4">
      <input type="hidden" name="atoId" value={atoId} />

      {estado.erro && (
        <p role="alert" className="mb-3 rounded-md bg-erro-bg px-3 py-2 text-xs text-erro">
          {estado.erro}
        </p>
      )}
      {estado.aviso && <p className="mb-3 text-xs text-sucesso">{estado.aviso}</p>}

      <div className="grid gap-x-3 sm:grid-cols-2">
        <Selecao rotulo="Tipo" name="tipo" opcoes={TIPOS_DE_ANEXO} />
        <Campo rotulo="Descrição" name="descricao" placeholder="opcional" />
      </div>

      <div className="mb-4">
        <label htmlFor="observacao" className="mb-1.5 block text-xs font-medium text-carvao-700">
          Observações
        </label>
        <textarea
          id="observacao"
          name="observacao"
          rows={3}
          maxLength={2000}
          placeholder="opcional — informação complementar sobre o documento"
          className="w-full rounded-md border border-carvao-100 bg-white px-3 py-2.5 text-sm text-carvao-700 outline-none focus:border-grafite-500"
        />
      </div>

      <div className="mb-4">
        <label htmlFor="arquivo" className="mb-1.5 block text-xs font-medium text-carvao-700">
          Arquivo
        </label>
        <input
          id="arquivo"
          name="arquivo"
          type="file"
          required
          accept={EXTENSOES_ACEITAS}
          className="w-full rounded-md border border-carvao-100 bg-white px-3 py-2.5 text-sm file:mr-3 file:rounded file:border-0 file:bg-carvao-100 file:px-3 file:py-1.5 file:text-xs"
        />
        <p className="mt-1 text-xs text-carvao-300">
          PDF, JPEG ou PNG, até 50 MB. O tipo é conferido pelo conteúdo do arquivo.
        </p>
      </div>

      <Botao type="submit" variante="secundario" carregando={pendente}>
        Anexar
      </Botao>
    </form>
  );
}

export function FormularioDeEnvio({
  atoId,
  documentos,
  destinatarios,
  arDigitalAtiva,
}: {
  atoId: string;
  documentos: { valor: string; rotulo: string }[];
  destinatarios: { valor: string; rotulo: string }[];
  arDigitalAtiva: boolean;
}) {
  const [estado, acao, pendente] = useActionState<EstadoDeFormulario, FormData>(
    registrarEnvio,
    {}
  );

  return (
    <form action={acao} className="rounded-lg border border-carvao-100 bg-white p-4">
      <input type="hidden" name="atoId" value={atoId} />

      {estado.erro && (
        <p role="alert" className="mb-3 rounded-md bg-erro-bg px-3 py-2 text-xs text-erro">
          {estado.erro}
        </p>
      )}
      {estado.aviso && <p className="mb-3 text-xs text-sucesso">{estado.aviso}</p>}

      <div className="grid gap-x-3 sm:grid-cols-3">
        <Selecao rotulo="Documento" name="documentoId" vazio="Selecione" opcoes={documentos} />
        <Selecao
          rotulo="Destinatário"
          name="destinatarioId"
          vazio="Selecione"
          opcoes={destinatarios}
        />
        <Selecao
          rotulo="Canal"
          name="canal"
          defaultValue={CanalEnvio.AR_DIGITAL}
          opcoes={[
            { valor: CanalEnvio.AR_DIGITAL, rotulo: "AR digital" },
            { valor: CanalEnvio.EMAIL, rotulo: "E-mail" },
            { valor: CanalEnvio.ENTREGA_MANUAL, rotulo: "Entrega manual" },
          ]}
        />
      </div>

      {arDigitalAtiva && (
        <p className="mb-3 text-[11px] text-carvao-500">
          Pelo AR digital, a Carta-Convite ao Interessado Solicitante sai somente por WhatsApp,
          e a ao Interessado Convidado, somente por e-mail. O comprovante de entrega é arquivado
          no procedimento quando a AR Online confirma a entrega.
        </p>
      )}

      <Botao type="submit" variante="secundario" carregando={pendente}>
        Registrar envio
      </Botao>
    </form>
  );
}

/**
 * Busca na AR Online a prova de entrega de um envio que ainda não tem — para
 * quando o aviso de entrega não chegou ou veio antes de o comprovante ficar
 * pronto.
 */
export function BuscarProvaDeEntrega({ atoId, envioId }: { atoId: string; envioId: string }) {
  const [estado, acao, pendente] = useActionState<EstadoDeFormulario, FormData>(
    buscarProvaDeEntrega,
    {}
  );

  return (
    <form action={acao} className="flex flex-wrap items-center gap-2">
      <input type="hidden" name="atoId" value={atoId} />
      <input type="hidden" name="envioId" value={envioId} />
      <button
        type="submit"
        disabled={pendente}
        className="rounded-md border border-carvao-100 px-3 py-1.5 text-[11px] font-medium text-grafite-700 hover:border-dourado-600 disabled:opacity-60"
      >
        {pendente ? "Consultando…" : "Buscar comprovante"}
      </button>
      {estado.erro && (
        <span role="alert" className="text-[11px] text-erro">
          {estado.erro}
        </span>
      )}
      {estado.aviso && <span className="text-[11px] text-sucesso">{estado.aviso}</span>}
    </form>
  );
}

/**
 * Gera o documento único (carta + comprovante) de um envio que ainda não tem:
 * envios anteriores a 12/2026, ou quando a geração automática falhou.
 */
export function GerarDocumentoUnico({ atoId, envioId }: { atoId: string; envioId: string }) {
  const [estado, acao, pendente] = useActionState<EstadoDeFormulario, FormData>(
    gerarDocumentoUnicoDoEnvio,
    {}
  );

  return (
    <form action={acao} className="flex flex-wrap items-center gap-2">
      <input type="hidden" name="atoId" value={atoId} />
      <input type="hidden" name="envioId" value={envioId} />
      <button
        type="submit"
        disabled={pendente}
        className="rounded-md border border-carvao-100 px-3 py-1.5 text-[11px] font-medium text-grafite-700 hover:border-dourado-600 disabled:opacity-60"
      >
        {pendente ? "Gerando…" : "Gerar documento único"}
      </button>
      {estado.erro && (
        <span role="alert" className="text-[11px] text-erro">
          {estado.erro}
        </span>
      )}
      {estado.aviso && <span className="text-[11px] text-sucesso">{estado.aviso}</span>}
    </form>
  );
}
