// Noel de férias — banner animado + trava de compra (2026-12-26)
// Uso: <script src="/noel-ferias.js" defer></script> antes de </body> no index.html
// Remover a tag reativa o site inteiro (estrutura intacta atrás).
(function(){
  var css=document.createElement('style');
  css.textContent='@keyframes nf-bob{0%,100%{transform:translateY(0) rotate(-2deg)}50%{transform:translateY(-14px) rotate(2deg)}}@keyframes nf-sway{0%,100%{transform:rotate(-4deg)}50%{transform:rotate(4deg)}}#noel-ferias{position:fixed;inset:0;z-index:99999;background:linear-gradient(160deg,rgba(10,40,60,.94),rgba(0,90,110,.92));display:flex;flex-direction:column;align-items:center;justify-content:center;text-align:center;color:#fff;padding:24px;font-family:system-ui,sans-serif}#noel-ferias .nf-emoji{font-size:84px;animation:nf-bob 2.2s ease-in-out infinite}#noel-ferias .nf-duendes{font-size:44px;animation:nf-sway 1.6s ease-in-out infinite}#noel-ferias h1{font-size:clamp(28px,6vw,52px);margin:12px 0 6px}#noel-ferias p{font-size:clamp(16px,3.4vw,22px);max-width:620px;line-height:1.45;margin:6px 0}#noel-ferias a{display:inline-block;margin-top:18px;background:#25D366;color:#fff;font-weight:700;padding:14px 28px;border-radius:999px;text-decoration:none;font-size:18px}';
  document.head.appendChild(css);
  var d=document.createElement('div');d.id='noel-ferias';d.setAttribute('role','dialog');d.setAttribute('aria-label','Papai Noel de férias');
  d.innerHTML='<div class="nf-emoji">🎅🏖️</div><div class="nf-duendes">🧝🧝‍♀️🤶</div><h1>Ho ho ho… estamos de férias!</h1><p>Eu, os duendes e a Mamãe Noel entregamos todos os presentes e agora estamos de papo pro ar na praia. 🌊</p><p>As videochamadas voltam em <strong>novembro de 2027</strong> — e quem entrar na lista de espera fica sabendo primeiro (com surpresa!).</p><a href="https://wa.me/5514981570008?text=Quero%20entrar%20na%20lista%20do%20Noel%20Chama%202027!" target="_blank" rel="noopener">Entrar na lista de espera 🎄</a>';
  document.body.appendChild(d);
  document.body.style.overflow='hidden';
  // Trava de compra: intercepta cliques em botões/links de checkout atrás do banner
  document.addEventListener('click',function(e){
    var t=e.target.closest('a,button');
    if(t && !d.contains(t)){e.preventDefault();e.stopPropagation();}
  },true);
})();
