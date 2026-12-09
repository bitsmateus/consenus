"use client";

import { useActionState } from "react";
import { gerarAta, type EstadoDeFormulario } from "@/acoes/fluxo";
import { avisar } from "@/components/ui/avisos";
import { Botao } from "@/components/ui/botao";

/**
 * Passo 5 — lavratura da ata.
 *
 * Mostra o motivo quando a ata não pode sair (falta Conciliador, falta o
 * registro dele no cadastro). Antes a ação lançava a exceção e o operador via
 * só "Não foi possível abrir esta tela" com um código (relato de 09/12/2026).
 */
export function LavrarAta({ atoId }: { atoId: string }) {
  const [estado, acao, pendente] = useActionState<EstadoDeFormulario, FormData>(
    async (anterior, entrada) => {
      const resultado = await gerarAta(anterior, entrada);
      // depois de lavrada a ata este formulário sai da tela; o aviso vai pelo
      // barramento do shell, que continua montado
      if (resultado.aviso) avisar(resultado.aviso);
      return resultado;
    },
    {}
  );

  return (
    <form action={acao} className="mb-3 rounded-lg bg-dourado-100 p-4">
      <input type="hidden" name="atoId" value={atoId} />

      {estado.erro && (
        <p role="alert" className="mb-3 rounded-md bg-erro-bg px-3 py-2 text-xs text-erro">
          {estado.erro}
        </p>
      )}

      <p className="mb-3 text-xs leading-relaxed text-dourado-600">
        Sessão registrada. <strong>A ata é obrigatória</strong> e encerra a
        esteira — vale para qualquer desfecho, inclusive quando ninguém
        comparece ou não houve acordo.
      </p>
      <Botao type="submit" disabled={pendente}>
        {pendente ? "Lavrando..." : "Lavrar a Ata"}
      </Botao>
    </form>
  );
}
