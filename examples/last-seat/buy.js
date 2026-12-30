// Ada and Lin press "buy" together.
const buy = (name) => fetch(`http://127.0.0.1:4321/?name=${name}`).then((r) => r.text());
for (const answer of await Promise.all([buy('ada'), buy('lin')])) console.log(answer);
