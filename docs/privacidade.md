# Privacidade, segurança e ética

Alinhado aos princípios éticos do Time de Engenharia de IA 30 e aos requisitos RNF04, RNF05, RNF07 e RNF12.

| Tema | Como o EstudaIA trata |
|---|---|
| Identificação | Sem cadastro, login ou cookies de rastreamento. A sessão é um identificador aleatório guardado no navegador. |
| Arquivos | Lidos, segmentados e indexados **no navegador**. Não são enviados a servidor algum. |
| O que vai ao LLM | Apenas a pergunta (reescrita, se houver histórico) e até 5 trechos selecionados, enviados à Groq (EUA). A chave da API fica só na função de borda. |
| Retenção | 24 horas no IndexedDB do navegador, com exclusão automática ao abrir o site após o prazo e exclusão imediata em **Encerrar e excluir tudo**. |
| Treinamento | Nenhum material é usado para treinar ou ajustar modelos. Recomenda-se ativar a retenção zero de dados (ZDR) no console do Groq. |
| Métricas | Só eventos anônimos (tipo, latência, se houve citação/recusa, tokens, avaliação). Sem texto de perguntas, respostas ou arquivos. IP não é armazenado. |
| Injeção de prompt | Trechos delimitados e marcados como dados; detecção de padrões de instrução na ingestão; prompts no servidor; filtro de saída para marcador interno, regras e segredos; avaliação E3. |
| Transparência | Aviso na tela inicial, citação de página/seção em cada frase, trecho original a um clique e recusa explícita sem evidência. |
| Limites | O assistente pode errar. A tela pede que o estudante confira as fontes. Sem OCR nesta versão. |
