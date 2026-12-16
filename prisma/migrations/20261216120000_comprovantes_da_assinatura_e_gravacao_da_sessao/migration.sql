-- Pedidos do cliente em 12/2026 (Dr. Sergio):
--
-- 1. Assinatura pela ZapSign: além do PDF assinado, o sistema arquiva o
--    histórico de atividades da ZapSign, valida a assinatura digital e gera um
--    PDF único com o assinado, o histórico e a página de validação.
-- 2. Sessão por Zoom: a gravação, o chat e a transcrição da reunião vêm para o
--    repositório do procedimento. Documento.idExterno guarda o id do arquivo
--    no Zoom, para não arquivar o mesmo arquivo duas vezes.

-- AlterEnum
ALTER TYPE "TipoDocumento" ADD VALUE 'HISTORICO_ASSINATURA';
ALTER TYPE "TipoDocumento" ADD VALUE 'ASSINADO_COM_COMPROVANTES';
ALTER TYPE "TipoDocumento" ADD VALUE 'GRAVACAO_SESSAO';
ALTER TYPE "TipoDocumento" ADD VALUE 'CONVERSA_SESSAO';
ALTER TYPE "TipoDocumento" ADD VALUE 'TRANSCRICAO_SESSAO';

-- AlterTable
ALTER TABLE "Documento" ADD COLUMN     "idExterno" TEXT;

-- AlterTable
ALTER TABLE "OperacaoAssinatura" ADD COLUMN     "assinaturaValida" BOOLEAN,
ADD COLUMN     "documentoUnicoId" TEXT,
ADD COLUMN     "historicoId" TEXT,
ADD COLUMN     "validacaoDetalhe" TEXT,
ADD COLUMN     "validadaEm" TIMESTAMPTZ(3);

-- CreateIndex
CREATE UNIQUE INDEX "Documento_idExterno_key" ON "Documento"("idExterno");

-- CreateIndex
CREATE UNIQUE INDEX "OperacaoAssinatura_historicoId_key" ON "OperacaoAssinatura"("historicoId");

-- CreateIndex
CREATE UNIQUE INDEX "OperacaoAssinatura_documentoUnicoId_key" ON "OperacaoAssinatura"("documentoUnicoId");

-- AddForeignKey
ALTER TABLE "OperacaoAssinatura" ADD CONSTRAINT "OperacaoAssinatura_historicoId_fkey" FOREIGN KEY ("historicoId") REFERENCES "Documento"("id") ON DELETE SET NULL ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "OperacaoAssinatura" ADD CONSTRAINT "OperacaoAssinatura_documentoUnicoId_fkey" FOREIGN KEY ("documentoUnicoId") REFERENCES "Documento"("id") ON DELETE SET NULL ON UPDATE CASCADE;

