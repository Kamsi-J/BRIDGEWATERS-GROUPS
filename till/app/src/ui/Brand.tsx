/** The Oaklands Amusement Park, a Bridge Waters property. White and red, like the park's logo. */
export function Brand() {
  return (
    <div className="brandmark">
      <img className="park-mark" src="/brand/oaklands-mark.png" alt="" />
      <span className="park-name">
        <span className="the">The Oaklands</span>
        <span className="kind">Amusement Park</span>
      </span>
      <span className="divider" aria-hidden="true" />
      <span className="group">
        <span>A Bridge Waters property</span>
        <img src="/brand/bridgewaters.png" alt="Bridge Waters" />
      </span>
    </div>
  );
}
