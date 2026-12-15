-- Carta-Convite por canal (pedido do cliente em 12/2026): ao Interessado
-- Solicitante só por WhatsApp, ao Interessado Convidado só por e-mail. O envio
-- por WhatsApp não tem laudo, então a prova de entrega passa a ser também o
-- comprovante da AR Online, arquivado como COMPROVANTE_ENTREGA.

-- AlterEnum
ALTER TYPE "TipoDocumento" ADD VALUE 'COMPROVANTE_ENTREGA';

-- AlterTable
ALTER TABLE "Envio" ADD COLUMN     "canaisExternos" TEXT[] DEFAULT ARRAY[]::TEXT[];
