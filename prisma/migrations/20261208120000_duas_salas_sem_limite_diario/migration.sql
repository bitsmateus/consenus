-- Pedido do cliente em 08/12/2026: duas salas (um conciliador em cada), com
-- até duas sessões no mesmo horário, e sem o teto de 15 sessões por dia.
ALTER TABLE "ConfiguracaoSistema" ADD COLUMN "sessoesSimultaneas" INTEGER NOT NULL DEFAULT 2;
ALTER TABLE "ConfiguracaoSistema" DROP COLUMN "maxSessoesPorDia";
